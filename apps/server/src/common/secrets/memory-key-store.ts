import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { KeyRow, KeyStore, SecretRow } from './key-store';

/** In-memory `KeyStore` for unit tests (the real one is exercised by pgTAP and the integration specs). */
export class MemoryKeyStore implements KeyStore {
  keys = new Map<string, KeyRow[]>();
  secrets: (SecretRow & { ws: string })[] = [];
  calls = { get: 0, create: 0, rewrap: 0 };
  /** Called inside `create` before it inserts (simulates a concurrent creator). */
  beforeCreate?: (ws: string, version: number) => void;

  async get(_tx: Transaction<DB>, ws: string, version: number | null): Promise<KeyRow | null> {
    this.calls.get++;
    const l = this.keys.get(ws) ?? [];
    if (version !== null) return l.find((k) => k.version === version) ?? null;
    return [...l].filter((k) => !k.retiredAt).sort((a, b) => b.version - a.version)[0] ?? null;
  }
  async list(_tx: Transaction<DB>, ws: string): Promise<KeyRow[]> {
    return [...(this.keys.get(ws) ?? [])];
  }
  async create(_tx: Transaction<DB>, ws: string, version: number, wrapped: Buffer, kekName: string): Promise<KeyRow> {
    this.calls.create++;
    this.beforeCreate?.(ws, version);
    const l = this.keys.get(ws) ?? [];
    const ex = l.find((k) => k.version === version);
    if (ex) return ex;
    if (version !== Math.max(0, ...l.map((k) => k.version)) + 1) throw new Error('bad version');
    const row = { version, wrappedDek: wrapped, kekName, retiredAt: null };
    this.keys.set(ws, [...l, row]);
    return row;
  }
  async rewrap(_tx: Transaction<DB>, ws: string, version: number, wrapped: Buffer, kekName: string): Promise<void> {
    this.calls.rewrap++;
    const k = (this.keys.get(ws) ?? []).find((x) => x.version === version)!;
    k.wrappedDek = wrapped;
    k.kekName = kekName;
  }
  async secretsBelow(_tx: Transaction<DB>, ws: string, version: number, afterId: string | null, limit: number): Promise<SecretRow[]> {
    return this.secrets
      .filter((s) => s.ws === ws && s.dekVersion < version && (afterId === null || s.id > afterId))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, limit);
  }
  async reencrypt(_tx: Transaction<DB>, ws: string, id: string, from: number, to: number, nonce: Buffer, ct: Buffer): Promise<boolean> {
    const s = this.secrets.find((x) => x.ws === ws && x.id === id && x.dekVersion === from);
    if (!s) return false;
    Object.assign(s, { dekVersion: to, nonce, ciphertext: ct });
    return true;
  }
  async retireUnused(_tx: Transaction<DB>, ws: string, below: number): Promise<number[]> {
    const out: number[] = [];
    for (const k of this.keys.get(ws) ?? []) {
      if (k.version < below && !k.retiredAt && !this.secrets.some((s) => s.ws === ws && s.dekVersion === k.version)) {
        k.retiredAt = new Date();
        out.push(k.version);
      }
    }
    return out;
  }
}
