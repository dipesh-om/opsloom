import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

export interface KeyRow {
  version: number;
  wrappedDek: Buffer;
  kekName: string;
  retiredAt: Date | null;
}

export interface SecretRow {
  id: string;
  name: string;
  dekVersion: number;
  nonce: Buffer;
  ciphertext: Buffer;
}

/**
 * The database side of the DEKs (`private.workspace_keys`) and of the secrets re-encryption: `PgKeyStore` calls the
 * tenant-checked `private.workspace_key_*` helpers of migration 0024; tests use an in-memory one. Every call runs in the
 * caller's transaction (`withTenant` / `withWorker` of the workspace).
 */
export interface KeyStore {
  /** `version` null = the active one (the highest not retired). */
  get(tx: Transaction<DB>, ws: string, version: number | null): Promise<KeyRow | null>;
  list(tx: Transaction<DB>, ws: string): Promise<KeyRow[]>;
  /** Inserts `version` (must be 1 or the highest + 1). When that version already exists (a concurrent creator) returns the stored row, which wins. */
  create(tx: Transaction<DB>, ws: string, version: number, wrapped: Buffer, kekName: string): Promise<KeyRow>;
  rewrap(tx: Transaction<DB>, ws: string, version: number, wrapped: Buffer, kekName: string): Promise<void>;
  /** Locks and returns up to `limit` secrets (by id, after `afterId`) encrypted under a DEK older than `version`. */
  secretsBelow(tx: Transaction<DB>, ws: string, version: number, afterId: string | null, limit: number): Promise<SecretRow[]>;
  /** Replaces one secret's ciphertext when it still has `fromVersion` (false: it changed meanwhile). */
  reencrypt(tx: Transaction<DB>, ws: string, id: string, fromVersion: number, dekVersion: number, nonce: Buffer, ciphertext: Buffer): Promise<boolean>;
  /** Retires every non-retired version below `belowVersion` that no secret uses; returns their versions. */
  retireUnused(tx: Transaction<DB>, ws: string, belowVersion: number): Promise<number[]>;
}

export const KEY_STORE = Symbol('KEY_STORE');
