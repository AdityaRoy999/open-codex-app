import { Host, Outbox, Preferences, ThreadState } from './types';

// Browser export uses the browser's durable storage APIs. Native clients resolve storage.ts,
// which keeps chat snapshots in SQLite and pairing credentials in the iOS Keychain.
const prefix = 'codex-remote:';
const read = <T>(key: string): T | null => {
  try { const value = globalThis.localStorage.getItem(prefix + key); return value === null ? null : JSON.parse(value) as T; }
  catch { return null; }
};
const write = (key: string, value: unknown) => {
  try { globalThis.localStorage.setItem(prefix + key, JSON.stringify(value)); }
  catch { throw new Error('Browser storage is unavailable. Check its privacy settings and available space.'); }
};
const hostKey = (id: string) => `host.${encodeURIComponent(id)}`;
let writes: Promise<unknown> = Promise.resolve();
function enqueue(op: () => void): Promise<void> {
  const result = writes.then(op); writes = result.catch(() => undefined); return result;
}
export const storage = {
  async get<T>(key: string) { await writes; return read<T>(`settings.${key}`); },
  set(key: string, value: unknown) { return enqueue(() => write(`settings.${key}`, value)); },
  async hosts() { return (await this.get<Host[]>('hosts')) ?? []; },
  async outbox(host: string) { await writes; return read<Outbox[]>(`outbox.${host}`) ?? []; },
  saveOutbox(row: Outbox) { return enqueue(() => { const rows = read<Outbox[]>(`outbox.${row.host}`) ?? []; write(`outbox.${row.host}`, [...rows.filter(item => item.clientRequestId !== row.clientRequestId), row]); }); },
  removeOutbox(host: string, id: string) { return enqueue(() => write(`outbox.${host}`, (read<Outbox[]>(`outbox.${host}`) ?? []).filter(row => row.clientRequestId !== id))); },
  async snapshots(host: string) { await writes; return read<Record<string, ThreadState>>(`snapshots.${host}`) ?? {}; },
  snapshot(host: string, state: ThreadState) { return enqueue(() => { const rows = read<Record<string, ThreadState>>(`snapshots.${host}`) ?? {}; write(`snapshots.${host}`, { ...rows, [state.thread.id]: state }); }); },
  async token(id: string) { return read<string>(await hostKey(id)); },
  async saveToken(id: string, token: string) { write(await hostKey(id), token); },
  async deleteToken(id: string) { globalThis.localStorage.removeItem(prefix + await hostKey(id)); },
  async preferences(host: string): Promise<Preferences> { return (await this.get<Preferences>(`preferences.${host}`)) ?? { model: null, effort: null, approvalPolicy: 'on-request', notifications: false }; },
};
