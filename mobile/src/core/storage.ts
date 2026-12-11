import * as SQLite from 'expo-sqlite';
import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';
import { Host, Outbox, Preferences, ThreadState } from './types';

let database: Promise<SQLite.SQLiteDatabase> | undefined;
const safeHostKey = async (value: string) => `host_${(await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value)).slice(0, 44)}`;
function db() {
  return database ??= (async () => {
    const d = await SQLite.openDatabaseAsync('codex-remote.db');
    await d.execAsync(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (host TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(host,id));
      CREATE TABLE IF NOT EXISTS snapshots (host TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(host,id));`);
    return d;
  })();
}
// Serialize durable transitions so a delayed write cannot resurrect a settled request.
let writes: Promise<unknown> = Promise.resolve();
function write(op: (d: SQLite.SQLiteDatabase) => Promise<unknown>): Promise<void> {
  const result = writes.then(async () => op(await db()));
  writes = result.catch(() => undefined);
  return result.then(() => undefined);
}
export const storage = {
  async get<T>(key: string): Promise<T | null> { await writes; const r = await (await db()).getFirstAsync<{ value: string }>('SELECT value FROM settings WHERE key=?', key); return r ? JSON.parse(r.value) as T : null; },
  set(key: string, value: unknown) { return write(d => d.runAsync('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', key, JSON.stringify(value))); },
  async hosts() { return (await this.get<Host[]>('hosts')) ?? []; },
  async outbox(host: string) { await writes; return (await (await db()).getAllAsync<{ value: string }>('SELECT value FROM outbox WHERE host=?', host)).map(r => JSON.parse(r.value) as Outbox); },
  saveOutbox(row: Outbox) { return write(d => d.runAsync('INSERT OR REPLACE INTO outbox(host,id,value) VALUES(?,?,?)', row.host, row.clientRequestId, JSON.stringify(row))); },
  removeOutbox(host: string, id: string) { return write(d => d.runAsync('DELETE FROM outbox WHERE host=? AND id=?', host, id)); },
  async snapshots(host: string) { await writes; const rows = await (await db()).getAllAsync<{ id: string; value: string }>('SELECT id,value FROM snapshots WHERE host=?', host); return Object.fromEntries(rows.map(r => [r.id, JSON.parse(r.value) as ThreadState])); },
  snapshot(host: string, state: ThreadState) { return write(d => d.runAsync('INSERT OR REPLACE INTO snapshots(host,id,value) VALUES(?,?,?)', host, state.thread.id, JSON.stringify(state))); },
  async token(id: string) { return SecureStore.getItemAsync(`codex.host.${await safeHostKey(id)}`); },
  async saveToken(id: string, token: string) { return SecureStore.setItemAsync(`codex.host.${await safeHostKey(id)}`, token, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }); },
  async deleteToken(id: string) { return SecureStore.deleteItemAsync(`codex.host.${await safeHostKey(id)}`); },
  async preferences(host: string): Promise<Preferences> { return (await this.get<Preferences>(`preferences.${host}`)) ?? { model: null, effort: null, approvalPolicy: 'on-request', notifications: false }; },
};
