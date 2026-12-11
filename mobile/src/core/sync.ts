import { Item, Snapshot, ThreadState, Turn } from './types';

export type LiveEvent = { type: string; method?: string; params?: Record<string, any>; threadId?: string; turnId?: string; syncEpoch?: string; syncRevision?: number; normalizedItem?: Item; event?: Record<string, any>; [key: string]: any };
const terminal = new Set(['completed', 'failed', 'interrupted', 'aborted', 'cancelled']);

export function mergeItem(old: Item, incoming: Item): Item {
  const next = { ...old, ...incoming };
  for (const field of ['text', 'aggregatedOutput'] as const) {
    const a = old[field], b = incoming[field];
    if (typeof a === 'string' && typeof b === 'string' && a.startsWith(b)) next[field] = a;
  }
  return next;
}

export function reduceLive(current: ThreadState | undefined, event: LiveEvent): ThreadState | undefined {
  if (!current || (event.syncEpoch && event.syncEpoch !== current.epoch)) return undefined;
  const revision = Number(event.syncRevision ?? current.revision);
  if (!Number.isFinite(revision) || revision < current.revision) return undefined;
  const p = event.params ?? {};
  let method = event.method ?? '';
  let turnId = p.turn?.id ?? p.turnId ?? event.turnId;
  let item: Item | undefined = p.item ?? event.normalizedItem;
  if (event.type === 'rollout_event') {
    const e = event.event ?? {};
    turnId = turnId ?? e.turn_id;
    if (e.type === 'task_started') method = 'turn/started';
    if (e.type === 'task_complete' || e.type === 'turn_aborted') method = 'turn/completed';
    if (item) method = 'item/completed';
  }
  if (!turnId) turnId = current.thread.turns?.slice().reverse().find(t => t.status === 'inProgress')?.id;
  if (!turnId || (!method.startsWith('turn/') && !method.startsWith('item/'))) return { ...current, revision, generation: current.generation + 1 };
  const turns = [...(current.thread.turns ?? [])];
  const index = turns.findIndex(t => t.id === turnId);
  const old: Turn = index < 0 ? { id: turnId, status: 'inProgress', items: [] } : turns[index];
  let turn: Turn = { ...old, items: [...old.items] };
  if (method === 'turn/started') turn = { ...turn, ...p.turn, items: turn.items, status: terminal.has(old.status) ? old.status : 'inProgress' };
  if (method === 'turn/completed') turn = { ...turn, ...p.turn, items: turn.items, status: p.turn?.status ?? (event.event?.type === 'turn_aborted' ? 'aborted' : 'completed') };
  const incomingItems: Item[] = [...(p.turn?.items ?? []), ...(item ? [item] : [])];
  for (const incoming of incomingItems) {
    if (!incoming.id) continue;
    const itemIndex = turn.items.findIndex(i => i.id === incoming.id);
    if (itemIndex < 0) turn.items.push(incoming); else turn.items[itemIndex] = mergeItem(turn.items[itemIndex], incoming);
  }
  if (method.endsWith('/delta') && p.itemId && typeof p.delta === 'string') {
    // Duplicate revisions are already reflected in an applied snapshot or earlier frame.
    if (revision <= current.revision || terminal.has(old.status)) return undefined;
    const field = method.includes('commandExecution') ? 'aggregatedOutput' : method.includes('reasoning') ? 'summary' : 'text';
    const kind = field === 'aggregatedOutput' ? 'commandExecution' : field === 'summary' ? 'reasoning' : 'agentMessage';
    let itemIndex = turn.items.findIndex(i => i.id === p.itemId);
    if (itemIndex < 0) { turn.items.push({ id: p.itemId, type: kind }); itemIndex = turn.items.length - 1; }
    const target = { ...turn.items[itemIndex] };
    if (field === 'summary') {
      const parts = [...(target.summary ?? [])]; const summaryIndex = Number(p.summaryIndex ?? 0);
      parts[summaryIndex] = String(typeof parts[summaryIndex] === 'object' ? (parts[summaryIndex] as {text:string})?.text ?? '' : parts[summaryIndex] ?? '') + p.delta;
      target.summary = parts;
    } else target[field] = String(target[field] ?? '') + p.delta;
    turn.items[itemIndex] = target;
  }
  if (index < 0) turns.push(turn); else turns[index] = turn;
  return { ...current, thread: { ...current.thread, turns }, revision, generation: current.generation + 1 };
}

export function mergeFreshSnapshot(current: ThreadState | undefined, snapshot: Snapshot, generationAtStart: number): ThreadState | undefined {
  if (snapshot.thread.id !== current?.thread.id && current) return undefined;
  if (!Number.isFinite(snapshot.syncRevision) || !snapshot.syncEpoch) throw new Error('Update the desktop host to enable reliable synchronization.');
  if (current && current.epoch === snapshot.syncEpoch && (snapshot.syncRevision < current.revision || (generationAtStart !== current.generation && snapshot.syncRevision <= current.revision))) return undefined;
  // The Python host overlays live records. Keep a longer streamed item when the canonical snapshot still has its prefix.
  const previous = new Map((current?.epoch === snapshot.syncEpoch ? current.thread.turns ?? [] : []).map(t => [t.id, t]));
  const turns = (snapshot.thread.turns ?? []).map(t => {
    const prior = previous.get(t.id); if (!prior) return t;
    const items = new Map(prior.items.map(i => [i.id, i]));
    return { ...t, items: t.items.map(i => items.has(i.id) ? mergeItem(items.get(i.id)!, i) : i) };
  });
  return { thread: { ...snapshot.thread, turns }, epoch: snapshot.syncEpoch, revision: snapshot.syncRevision, generation: (current?.generation ?? 0) + 1 };
}

export function cleanAttachment(input: {type:string;path:string;name?:string}): {type:string;path:string;name?:string} {
  return { type: input.type, path: input.path, ...(input.name ? { name: input.name } : {}) };
}

export class CompletionTracker {
  observed = new Map<string, string>(); delivered = new Set<string>();
  start(threadId: string, turnId?: string) { this.observed.set(threadId, turnId ?? this.observed.get(threadId) ?? `observed-${Date.now()}`); }
  finish(threadId: string, turnId?: string, status = 'completed') {
    const id = turnId ?? this.observed.get(threadId); this.observed.delete(threadId);
    if (!id) return null;
    const key = `${threadId}:${id}`; if (this.delivered.has(key)) return null;
    this.delivered.add(key); if (this.delivered.size > 200) this.delivered.delete(this.delivered.values().next().value!);
    return ['aborted','interrupted','cancelled'].includes(status) ? null : { key, threadId, turnId: id, status };
  }
}
