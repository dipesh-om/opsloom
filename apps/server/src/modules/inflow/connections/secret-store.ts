import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { inflowSecretName, namedSecretName, sealedOf, type SealedRow } from '../../../common/secrets/secret-names';
import { SecretBox } from '../../../common/secrets/secret-box';
import type { DB } from '../../../db/schema.generated';

/**
 * Inflow's window on the encrypted secret store (formerly the Vault, spec 12). Thin wrapper over the
 * `private.inflow_secret_*` helpers (migration 0024), which are `security definer`, refuse a caller who is not a member
 * of `ws` (worker claims count) and are executable by `wb_app` only; the DB only ever sees ciphertext. `name` is
 * `conn:<connectionId>` (H also stores `oauth:<connectionId>`); the stored name is `inflow:<ws>:<name>`.
 *
 * Row id: a put allocates a fresh `randomUUID()` and the upsert on (workspace, name) keeps the row id it is given (the
 * id is in the AAD, so every put re-seals under the new id); a get re-reads the id the row carries.
 * Plaintext only ever travels through `get`'s return value: never log or return it.
 */
@Injectable()
export class InflowSecretStore {
  constructor(private readonly box: SecretBox) {}

  /** Creates or rotates the secret; returns the secret row id. */
  async put(tx: Transaction<DB>, ws: string, name: string, secret: string): Promise<string> {
    const id = randomUUID();
    const s = await this.box.seal(tx, ws, inflowSecretName(ws, name), id, secret);
    const r = await sql<{ id: string }>`select private.inflow_secret_put(${ws}::uuid, ${name}, ${id}::uuid, ${s.dekVersion}::int, ${s.nonce}, ${s.ciphertext}) as id`.execute(tx);
    return r.rows[0]!.id;
  }

  /** The plaintext, or null when there is no such secret. */
  async get(tx: Transaction<DB>, ws: string, name: string): Promise<string | null> {
    // a connection linked to a named config secret (private.link_inflow_secret) resolves through the name
    if (name.startsWith('conn:')) {
      const l = await sql<{ n: string | null }>`select private.inflow_secret_link(${ws}::uuid, ${name.slice('conn:'.length)}::uuid) as n`.execute(tx);
      const linked = l.rows[0]?.n ?? null;
      if (linked !== null) {
        const nr = await sql<SealedRow>`select * from private.named_secret_value(${ws}::uuid, ${linked})`.execute(tx);
        const nf = sealedOf(nr.rows[0]);
        return nf ? this.box.open(tx, ws, namedSecretName(ws, linked), nf.id, nf.sealed) : null;
      }
    }
    const r = await sql<SealedRow>`select * from private.inflow_secret_get(${ws}::uuid, ${name})`.execute(tx);
    const f = sealedOf(r.rows[0]);
    return f ? this.box.open(tx, ws, inflowSecretName(ws, name), f.id, f.sealed) : null;
  }

  /** No-op when the secret does not exist. */
  async delete(tx: Transaction<DB>, ws: string, name: string): Promise<void> {
    await sql`select private.inflow_secret_delete(${ws}::uuid, ${name})`.execute(tx);
  }
}

/** Stored name suffix of a connection's secret. */
export const connSecretName = (connectionId: string): string => `conn:${connectionId}`;
