import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from sync_store import DeliveryStore, DeliveryConflict, attach_deliveries, merge_turns
import test_server as backend
server = backend.server


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.store = DeliveryStore(Path(self.temp.name) / 'receipts.sqlite')

    def tearDown(self):
        self.temp.cleanup()

    def test_receipts_survive_reopening_and_do_not_resend_accepted_or_uncertain(self):
        self.assertIsNone(self.store.begin('chat', 'one', {'text': 'hello'}))
        with self.assertRaises(DeliveryConflict):
            self.store.begin('chat', 'one', {'text': 'hello'})
        self.store.finish('chat', 'one', 'accepted', {'turnId': 'turn'})
        reopened = DeliveryStore(self.store.path)
        self.assertEqual(reopened.begin('chat', 'one', {'text': 'hello'}), {'turnId': 'turn'})
        with self.assertRaises(DeliveryConflict):
            reopened.begin('chat', 'one', {'text': 'different'})
        reopened.begin('chat', 'two', {'text': 'next'})
        reopened.finish('chat', 'two', 'uncertain')
        with self.assertRaises(DeliveryConflict):
            reopened.begin('chat', 'two', {'text': 'next'})

    def test_same_text_prompts_match_distinct_canonical_occurrences(self):
        for request in ['one', 'two']:
            self.store.begin('chat', request, {'text': 'again'})
            self.store.finish('chat', request, 'accepted', {'turnId': 'turn'})
        thread = {'id': 'chat', 'turns': [{'id': 'turn', 'items': [{'id': 'real-1', 'type': 'userMessage', 'content': [{'type': 'text', 'text': 'again'}]}]}]}
        merged, pending = attach_deliveries(thread, self.store.pending('chat'))
        self.assertEqual(len(merged['turns'][0]['items']), 2)
        self.assertEqual(len(pending), 1)
        self.assertEqual(merged['turns'][0]['items'][0]['clientRequestId'], 'one')
        self.assertEqual(merged['turns'][0]['items'][1]['clientRequestId'], 'two')
        merged['turns'][0]['items'][1] = {'id': 'real-2', 'type': 'userMessage', 'content': [{'type': 'text', 'text': 'again'}]}
        final, pending = attach_deliveries(merged, self.store.pending('chat'))
        self.assertEqual(len(final['turns'][0]['items']), 2)
        self.assertEqual(pending, [])
        self.assertNotIn('clientRequestId', thread['turns'][0]['items'][0])

    def test_stale_snapshots_cannot_replace_streamed_output(self):
        old = {'turns': [{'id': 'turn', 'items': [{'id': 'item', 'type': 'agentMessage', 'text': 'A'}]}]}
        live = [{'id': 'turn', 'status': 'inProgress', 'items': [{'id': 'item', 'type': 'agentMessage', 'text': 'A complete response'}]}]
        merged = merge_turns(old, live)
        self.assertEqual(merged['turns'][0]['items'][0]['text'], 'A complete response')
        self.assertEqual(old['turns'][0]['items'][0]['text'], 'A')

    def test_reverted_messages_do_not_reappear_or_resend(self):
        for request, turn in [('keep', 'first'), ('remove', 'last')]:
            self.store.begin('chat', request, {'text': request})
            self.store.finish('chat', request, 'accepted', {'turnId': turn})
        self.store.retire_after_revert('chat', [{'id': 'first'}])
        self.assertEqual([r['request_id'] for r in self.store.pending('chat')], ['keep'])
        self.assertEqual(self.store.reverted_ids('chat'), ['remove'])
        with self.assertRaisesRegex(DeliveryConflict, 'reverted'):
            self.store.begin('chat', 'remove', {'text': 'remove'})


class SyncRouteTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = backend.BackendTests.asyncSetUp
    asyncTearDown = backend.BackendTests.asyncTearDown
    async def test_web_deep_link_and_missing_assets(self):
        directory = self.root / 'mobile' / 'dist-web'
        directory.mkdir(parents=True)
        (directory / 'index.html').write_text('<html>Native shared UI</html>')
        (directory / 'entry.js').write_text('console.log("bundle")')
        self.assertIn('Native shared UI', (await self.client.get('/chat/example')).text)
        self.assertEqual((await self.client.get('/entry.js')).status_code, 200)
        self.assertEqual((await self.client.get('/missing.js')).status_code, 404)
        self.assertEqual((await self.client.get('/api/missing')).status_code, 404)
    async def test_duplicate_send_gets_the_receipt_without_a_second_turn(self):
        body = {'text': 'hello', 'clientRequestId': 'one'}
        sender = AsyncMock(return_value={'mode': 'start', 'turn': {'id': 'turn'}})
        with patch.object(server, '_send_thread_input', sender):
            one = await self.client.post('/api/threads/chat/send', json=body)
            two = await self.client.post('/api/threads/chat/send', json=body)
        self.assertEqual(one.status_code, 200)
        self.assertEqual(one.json(), two.json())
        self.assertEqual(sender.await_count, 1)
        self.assertEqual(one.json()['item']['clientRequestId'], 'one')
        with patch.object(server.bridge, 'request', AsyncMock(return_value={'thread': {'id': 'chat', 'turns': []}})):
            reopened = await self.client.get('/api/threads/chat')
        self.assertEqual(reopened.json()['thread']['turns'][0]['items'][0]['content'][0]['text'], 'hello')

    async def test_uncertain_send_is_not_repeated_on_retry(self):
        sender = AsyncMock(side_effect=TimeoutError)
        body = {'text': 'hello', 'clientRequestId': 'one'}
        with patch.object(server, '_send_thread_input', sender):
            self.assertEqual((await self.client.post('/api/threads/chat/send', json=body)).status_code, 504)
            self.assertEqual((await self.client.post('/api/threads/chat/send', json=body)).status_code, 409)
        self.assertEqual(sender.await_count, 1)

    async def test_active_writer_refuses_instead_of_forking(self):
        worker = AsyncMock()
        worker.request.side_effect = [{'data': []}, RuntimeError('active writer holds the rollout')]
        with self.assertRaises(server.HTTPException) as failure:
            await server._ensure_writable_thread(worker, 'chat')
        self.assertEqual(failure.exception.status_code, 409)
        self.assertEqual([c.args[0] for c in worker.request.call_args_list], ['thread/loaded/list', 'thread/resume'])

    async def test_desktop_user_record_streams_before_completion(self):
        watcher = server.RolloutWatcher(server.bridge)
        events = AsyncMock()
        with patch.object(server.bridge, 'broadcast', events):
            await watcher._process_record('chat', {'type': 'event_msg', 'payload': {'type': 'task_started', 'turn_id': 'turn'}})
            await watcher._process_record('chat', {'type': 'response_item', 'payload': {'type': 'message', 'role': 'user', 'id': 'user', 'content': [{'type': 'input_text', 'text': 'hello'}]}})
        notifications = [c.args[0] for c in events.call_args_list if c.args[0]['type'] == 'rpc_notification']
        self.assertEqual(notifications[0]['params']['item']['type'], 'userMessage')
        self.assertEqual(notifications[0]['params']['turnId'], 'turn')
        self.assertEqual(watcher.live_turns['chat'][0]['items'][0]['content'][0]['text'], 'hello')

    async def test_new_revision_does_not_join_an_older_inflight_snapshot(self):
        gate = asyncio.Event()
        calls = 0
        async def read(*args):
            nonlocal calls
            calls += 1
            count = calls
            await gate.wait()
            return {'thread': {'id': 'chat', 'turns': [], 'name': str(count)}}
        with patch.object(server.bridge, 'request', side_effect=read):
            old = asyncio.create_task(server.api_thread_read('chat', server_request()))
            await asyncio.sleep(.01)
            server.invalidate_thread('chat')
            new = asyncio.create_task(server.api_thread_read('chat', server_request()))
            await asyncio.sleep(.01)
            gate.set()
            first, second = await asyncio.gather(old, new)
        self.assertEqual(calls, 2)
        self.assertLess(first['syncRevision'], second['syncRevision'])


def server_request():
    from test_server import request
    return request()
