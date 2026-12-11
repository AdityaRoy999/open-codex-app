import { Accepted, Attachment, Item, Outbox, PendingMessage, Snapshot, ThreadState, itemText, userItems, Thread } from './types';

export function validateAcceptance(value: Accepted, row: Outbox): Accepted {
  if (value.threadId !== row.threadId) throw new Error('The host tried to change this chat. Nothing was redirected. Refresh and try again.');
  if (value.clientRequestId !== row.clientRequestId || !Number.isFinite(value.syncRevision) || !['start', 'steer', 'desktop'].includes(value.mode) || typeof value.syncEpoch !== 'string') {
    throw new Error('The host did not confirm this request ID. Check the chat before retrying.');
  }
  return value;
}

function attachmentsMatch(item: Item, attachments: Attachment[]): boolean {
  return attachments.every(a => (item.content ?? []).some(c => c.path === a.path || c.url === a.path || c.imageUrl === a.path));
}

/** Match stable IDs first; text fallback is fenced by the accepted turn and pre-send item IDs.
 * Each snapshot occurrence can settle at most one request, including repeated prompts. */
export function reconcileOutbox(rows: Outbox[], snapshot: Snapshot): { remaining: Outbox[]; settled: string[] } {
  const users = userItems(snapshot.thread);
  const claimed = new Set<string>();
  const settled: string[] = [];
  const remaining: Outbox[] = [];
  for (const original of [...rows].sort((a, b) => a.createdAt - b.createdAt)) {
    if (original.threadId !== snapshot.thread.id) { remaining.push(original); continue; }
    if (snapshot.revertedRequestIds?.includes(original.clientRequestId)) { settled.push(original.clientRequestId); continue; }
    const pending = normalizePending(snapshot.pendingMessages?.find(p => (p.clientRequestId === original.clientRequestId || p.item?.clientRequestId === original.clientRequestId) && (!p.deliveryStatus || p.deliveryStatus === 'accepted')), snapshot);
    const accepted = original.accepted ?? pending;
    const row: Outbox = accepted ? { ...original, status: 'accepted', accepted } : original;
    const match = users.find(u => !claimed.has(u.key) && (
      u.item.clientRequestId === row.clientRequestId ||
      (!!accepted?.item?.id && u.item.id === accepted.item.id) ||
      (!!(accepted?.turn?.id ?? accepted?.turnId) && u.turnId === (accepted?.turn?.id ?? accepted?.turnId) && !row.baseline.includes(u.key) &&
        itemText(u.item).trim() === row.payload.text.trim() && attachmentsMatch(u.item, row.payload.attachments))
    ));
    if (match && (!accepted || !accepted.syncEpoch || accepted.syncEpoch !== snapshot.syncEpoch || snapshot.syncRevision >= accepted.syncRevision)) {
      claimed.add(match.key); settled.push(row.clientRequestId);
    } else remaining.push(row);
  }
  return { remaining, settled };
}

function normalizePending(pending: PendingMessage | undefined, snapshot: Snapshot): Accepted | undefined {
  if (!pending) return undefined;
  const item = pending.item ?? pending;
  const turn = pending.turn ?? (pending.turnId ? snapshot.thread.turns?.find(t => t.id === pending.turnId) : undefined) ?? null;
  return { threadId: pending.threadId ?? snapshot.thread.id, clientRequestId: pending.clientRequestId ?? item.clientRequestId ?? '', turn, turnId: pending.turnId, mode: pending.mode ?? 'desktop', item, syncRevision: pending.syncRevision ?? snapshot.syncRevision, syncEpoch: pending.syncEpoch ?? snapshot.syncEpoch };
}

export function applySnapshot(current: ThreadState | undefined, snapshot: Snapshot, generationAtStart: number): ThreadState | undefined {
  if (!Number.isFinite(snapshot.syncRevision) || typeof snapshot.syncEpoch !== 'string') throw new Error('Update the host: epoch-aware chat synchronization is required.');
  // A new epoch is a server reset. Accept its snapshot as the new baseline and never compare revisions across epochs.
  if (current && snapshot.syncEpoch === current.epoch && (snapshot.syncRevision < current.revision ||
      (current.generation !== generationAtStart && snapshot.syncRevision <= current.revision))) return undefined;
  return { thread: snapshot.thread, revision: snapshot.syncRevision, epoch: snapshot.syncEpoch, generation: (current?.generation ?? 0) + 1 };
}

export function applyDelta(current: ThreadState | undefined, event: { turnId: string; itemId: string; delta: string; syncRevision: number; method: string }): ThreadState | undefined {
  if (!current || !Number.isFinite(event.syncRevision) || event.syncRevision < current.revision) return undefined;
  const turn = current.thread.turns?.find(t => t.id === event.turnId);
  if (!turn || turn.status !== 'inProgress' || !turn.items.some(i => i.id === event.itemId)) return undefined;
  const field = event.method.includes('commandExecution') ? 'aggregatedOutput' : 'text';
  return { revision: event.syncRevision, epoch: current.epoch, generation: current.generation + 1, thread: { ...current.thread,
    turns: current.thread.turns?.map(t => t.id !== turn.id ? t : { ...t, items: t.items.map(i => i.id !== event.itemId ? i : { ...i, [field]: String(i[field] ?? '') + event.delta }) }) } };
}

export function recoverOutbox(rows: Outbox[]): Outbox[] {
  return rows.map(r => ['sending', 'queued'].includes(r.status) ? { ...r, status: 'ambiguous', error: 'Delivery could not be confirmed. Refresh this chat before retrying.' } : r);
}

export function pendingVisible(row: Outbox, thread?: Thread): boolean {
  return !thread || !userItems(thread).some(u => u.item.clientRequestId === row.clientRequestId || (!!row.accepted?.item?.id && row.accepted.item.id === u.item.id));
}
