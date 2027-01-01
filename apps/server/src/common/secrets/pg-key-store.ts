import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { KeyRow, KeyStore, SecretRow } from './key-store';

interface RawKey {
  version: number | null;
  wrapped_dek: Buffer | null;
  kek_name: string | null;
  retired_at: Date | null;
}
const toKey = (r: RawKey | undefined): KeyRow | null =>
  r && r.version !== null && r.wrapped_dek !== null && r.kek_name !== null
    ? { version: r.version, wrappedDek: r.wrapped_dek, kekName: r.kek_name, retiredAt: r.retired_at }
    : null;

@Injectable()
export class PgKeyStore implements KeyStore {
  async get(tx: Transaction<DB>, ws: string, version: number | null): Promise<KeyRow | null> {
    const r = await sql<RawKey>`select * from private.workspace_key_get(${ws}::uuid, ${version}::int)`.execute(tx);
    return toKey(r.rows[0]);
  }

  async list(tx: Transaction<DB>, ws: string): Promise<KeyRow[]> {
    const r = await sql<RawKey>`select * from private.workspace_key_list(${ws}::uuid)`.execute(tx);
    return r.rows.map((x) => toKey(x)).filter((x): x is KeyRow => x !== null);
  }

  async create(tx: Transaction<DB>, ws: string, version: number, wrapped: Buffer, kekName: string): Promise<KeyRow> {
    const r = await sql<RawKey>`select * from private.workspace_key_create(${ws}::uuid, ${version}::int, ${wrapped}::bytea, ${kekName}::text)`.execute(tx);
    const k = toKey(r.rows[0]);
    if (!k) throw new Error('workspace_key_create returned no row');
    return k;
  }

  async rewrap(tx: Transaction<DB>, ws: string, version: number, wrapped: Buffer, kekName: string): Promise<void> {
    await sql`select private.workspace_key_rewrap(${ws}::uuid, ${version}::int, ${wrapped}::bytea, ${kekName}::text)`.execute(tx);
  }

  async secretsBelow(tx: Transaction<DB>, ws: string, version: number, afterId: string | null, limit: number): Promise<SecretRow[]> {
    const r = await sql<{ id: string; name: string; dek_version: number; nonce: Buffer; ciphertext: Buffer }>`
      select * from private.secrets_below_version(${ws}::uuid, ${version}::int, ${afterId}::uuid, ${limit}::int)`.execute(tx);
    return r.rows.map((x) => ({ id: x.id, name: x.name, dekVersion: x.dek_version, nonce: x.nonce, ciphertext: x.ciphertext }));
  }

  async reencrypt(tx: Transaction<DB>, ws: string, id: string, fromVersion: number, dekVersion: number, nonce: Buffer, ciphertext: Buffer): Promise<boolean> {
    const r = await sql<{ ok: boolean }>`
      select private.secret_reencrypt(${ws}::uuid, ${id}::uuid, ${fromVersion}::int, ${dekVersion}::int, ${nonce}::bytea, ${ciphertext}::bytea) as ok`.execute(tx);
    return r.rows[0]?.ok === true;
  }

  async retireUnused(tx: Transaction<DB>, ws: string, belowVersion: number): Promise<number[]> {
    const r = await sql<{ v: number }>`select v from private.workspace_keys_retire_unused(${ws}::uuid, ${belowVersion}::int) as v`.execute(tx);
    return r.rows.map((x) => x.v);
  }
}
