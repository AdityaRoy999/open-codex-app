"""Durable delivery receipts and overlays for snapshots that lag the live writer."""
import copy
import hashlib
import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path


class DeliveryConflict(Exception):
    pass


class DeliveryStore:
    def __init__(self, path):
        self.path = Path(path)

    @contextmanager
    def connect(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=5)
        try:
            db.row_factory = sqlite3.Row
            db.execute("""CREATE TABLE IF NOT EXISTS deliveries(
                thread_id TEXT, request_id TEXT, fingerprint TEXT, status TEXT,
                payload TEXT, response TEXT, created REAL,
                PRIMARY KEY(thread_id,request_id))""")
            with db:
                yield db
        finally:
            db.close()

    def begin(self, thread_id, request_id, payload):
        fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM deliveries WHERE thread_id=? AND request_id=?", (thread_id, request_id)).fetchone()
            if row:
                if row['fingerprint'] != fingerprint:
                    raise DeliveryConflict("The request ID belongs to a different message")
                if row['status'] == 'reverted':
                    raise DeliveryConflict("This message was reverted. Send a new message instead of retrying its old request ID.")
                if row['status'] == 'accepted':
                    return json.loads(row['response'])
                if row['status'] in ('sending', 'uncertain'):
                    raise DeliveryConflict("Delivery is still pending or uncertain. Refresh the chat before retrying; the host will not send it twice.")
                db.execute("UPDATE deliveries SET status='sending' WHERE thread_id=? AND request_id=?", (thread_id, request_id))
            else:
                db.execute("INSERT INTO deliveries VALUES(?,?,?,'sending',?,NULL,?)", (thread_id, request_id, fingerprint, json.dumps(payload), time.time()))
        return None

    def finish(self, thread_id, request_id, status, response=None):
        with self.connect() as db:
            db.execute("UPDATE deliveries SET status=?,response=? WHERE thread_id=? AND request_id=?", (status, json.dumps(response) if response else None, thread_id, request_id))

    def pending(self, thread_id):
        with self.connect() as db:
            rows = db.execute("SELECT * FROM deliveries WHERE thread_id=? AND status IN ('accepted','sending','uncertain') ORDER BY created", (thread_id,)).fetchall()
        return [dict(row, payload=json.loads(row['payload']), response=json.loads(row['response']) if row['response'] else None) for row in rows]

    def retire_after_revert(self, thread_id, retained_turns):
        """Retain idempotency tombstones without re-overlaying rolled-back prompts."""
        retained = {turn['id'] for turn in retained_turns if turn.get('id')}
        with self.connect() as db:
            rows = db.execute("SELECT request_id,response FROM deliveries WHERE thread_id=? AND status IN ('accepted','sending','uncertain')", (thread_id,)).fetchall()
            for row in rows:
                response = json.loads(row['response']) if row['response'] else {}
                turn_id = response.get('turnId') or (response.get('turn') or {}).get('id')
                if turn_id not in retained:
                    db.execute("UPDATE deliveries SET status='reverted' WHERE thread_id=? AND request_id=?", (thread_id, row['request_id']))

    def reverted_ids(self, thread_id):
        with self.connect() as db:
            return [row['request_id'] for row in db.execute("SELECT request_id FROM deliveries WHERE thread_id=? AND status='reverted'", (thread_id,))]


def content_signature(item):
    return json.dumps([{key: value for key, value in part.items() if key in ('type', 'text', 'path', 'url')} for part in item.get('content', []) if isinstance(part, dict)], sort_keys=True)


def merge_turns(thread, overlay):
    """Merge by stable item/turn ID; never replace fresh streamed output with old text."""
    result = copy.deepcopy(thread)
    turns = result.setdefault('turns', [])
    by_turn = {turn['id']: turn for turn in turns if isinstance(turn, dict) and turn.get('id')}
    for extra in overlay:
        tid = extra.get('id')
        if not tid:
            continue
        turn = by_turn.get(tid)
        if turn is None:
            turn = copy.deepcopy(extra)
            turns.append(turn)
            by_turn[tid] = turn
            continue
        if extra.get('status'):
            if turn.get('status') not in ('completed', 'failed', 'aborted', 'interrupted') or extra['status'] != 'inProgress':
                turn['status'] = extra['status']
        items = turn.setdefault('items', [])
        by_item = {item.get('id'): index for index, item in enumerate(items) if item.get('id')}
        for item in extra.get('items', []):
            index = by_item.get(item.get('id'))
            if index is None:
                by_item[item.get('id')] = len(items)
                items.append(copy.deepcopy(item))
            else:
                prior = items[index]
                merged = {**prior, **item}
                for key in ('text', 'aggregatedOutput'):
                    if isinstance(prior.get(key), str) and isinstance(item.get(key), str) and prior[key].startswith(item[key]):
                        merged[key] = prior[key]
                items[index] = merged
    return result


def attach_deliveries(thread, records):
    result = copy.deepcopy(thread)
    pending = []
    for record in records:
        response = record.get('response') or {}
        payload = record['payload']
        request_id = record['request_id']
        item = {'id': 'remote-' + request_id, 'type': 'userMessage', 'clientRequestId': request_id,
                'content': ([{'type': 'text', 'text': payload['text']}] if payload.get('text') else []) + payload.get('attachments', []),
                'deliveryStatus': record['status']}
        turn_id = response.get('turnId') or (response.get('turn') or {}).get('id')
        candidates = [t for t in result.get('turns', []) if not turn_id or t.get('id') == turn_id]
        matched = any(i.get('clientRequestId') == request_id or i.get('id') == item['id'] for t in candidates for i in t.get('items', []))
        if not matched and (turn_id or response.get('baselineIds') is not None):
            # Claim at most one canonical occurrence per receipt, including repeated identical prompts.
            for turn in candidates:
                for existing in turn.get('items', []):
                    if existing.get('type') == 'userMessage' and not existing.get('clientRequestId') and existing.get('id') not in response.get('baselineIds', []) and content_signature(existing) == content_signature(item):
                        existing['clientRequestId'] = request_id
                        matched = True
                        break
                if matched:
                    break
        if not matched:
            pending.append(dict(item, turnId=turn_id))
            if record['status'] == 'accepted' and turn_id:
                result = merge_turns(result, [{'id': turn_id, 'items': [item]}])
    return result, pending
