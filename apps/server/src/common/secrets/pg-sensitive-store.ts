import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { sealedOf, type SealedRow } from './secret-names';
import type { SealedSecret } from './secret-box';
import type { SensitiveStore } from './sensitive-value.service';

/**
 * `SensitiveStore` over `private.secrets` (SP-CB-01): the `private.sensitive_value_*` helpers are `security definer`, refuse a
 * caller who is not a member of the workspace, build the stored name `sv:<workspace>:<token>` themselves and only ever see
 * ciphertext. The rows are ordinary `private.secrets` rows, so DEK rotation, re-wrap, retirement and workspace shredding cover them.
 */
@Injectable()
export class PgSensitiveStore implements SensitiveStore {
  async put(tx: Transaction<DB>, ws: string, token: string, s: SealedSecret): Promise<void> {
    await sql`select private.sensitive_value_put(${ws}::uuid, ${token}::uuid, ${s.dekVersion}::int, ${s.nonce}::bytea, ${s.ciphertext}::bytea)`.execute(tx);
  }

  async get(tx: Transaction<DB>, ws: string, token: string): Promise<SealedSecret | null> {
    const r = await sql<SealedRow>`select * from private.sensitive_value_get(${ws}::uuid, ${token}::uuid)`.execute(tx);
    return sealedOf(r.rows[0])?.sealed ?? null;
  }

  async delete(tx: Transaction<DB>, ws: string, token: string): Promise<void> {
    await sql`select private.sensitive_value_delete(${ws}::uuid, ${token}::uuid)`.execute(tx);
  }
}
