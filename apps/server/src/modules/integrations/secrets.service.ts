import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { SecretBox } from '../../common/secrets/secret-box';
import { connectorSecretName, namedSecretName, sealedOf, type SealedRow } from '../../common/secrets/secret-names';
import type { DB } from '../../db/schema.generated';
import { isPgError, mapPgError } from '../../db/pg-errors';

/**
 * The connector-secret entry point: it seals with `SecretBox` (envelope encryption, spec 12) and calls the SQL wrappers
 * of migration 0024, which are security definer, refuse anything but the `wb_service` login with a workspace member,
 * look the connector up by `(workspace_id, id)` and store only ciphertext in `private.secrets`. `wb_app` cannot read or
 * write `connectors.secret_id`, so nothing else can reach it.
 *
 * Row id: a set allocates `randomUUID()` (it goes into the AAD, so it is chosen before sealing); the wrapper stores it as
 * `connectors.secret_id`; a read takes the id from the wrapper's result and opens with it.
 *
 * The secret travels only as a bound parameter. Every failure is rethrown without the driver's message or stack (a
 * `PlatformError` from the mapped SQLSTATE, else a bare `internal`), so the value cannot reach a log or a response.
 */
@Injectable()
export class SecretsService {
  constructor(private readonly box: SecretBox) {}

  /** Creates or replaces the connector's secret. The wrapper locks the connector row, so concurrent sets leave one row. */
  async set(tx: Transaction<DB>, ws: string, connectorId: string, secret: string): Promise<void> {
    await this.#call(async () => {
      const id = randomUUID();
      const s = await this.box.seal(tx, ws, connectorSecretName(ws, connectorId), id, secret);
      await sql`select private.set_connector_secret(${ws}::uuid, ${connectorId}::uuid, ${id}::uuid, ${s.dekVersion}::int, ${s.nonce}, ${s.ciphertext})`.execute(tx);
    });
  }

  /** Deletes the connector's secret; a connector without one is a no-op. */
  async clear(tx: Transaction<DB>, ws: string, connectorId: string): Promise<void> {
    await this.#call(() => sql`select private.clear_connector_secret(${ws}::uuid, ${connectorId}::uuid)`.execute(tx));
  }

  /** The decrypted value, or null when the connector has none. For the executor (Task 14); no endpoint returns it. */
  async value(tx: Transaction<DB>, ws: string, connectorId: string): Promise<string | null> {
    return this.#call(async () => {
      const r = await sql<SealedRow>`select * from private.connector_secret_value(${ws}::uuid, ${connectorId}::uuid)`.execute(tx);
      const f = sealedOf(r.rows[0]);
      if (!f) return null;
      // a connector linked to a named config secret resolves to that secret's value, sealed under the name's AAD
      const l = await sql<{ secret_name: string | null }>`select secret_name from public.connectors where workspace_id = ${ws}::uuid and id = ${connectorId}::uuid`.execute(tx);
      const linked = l.rows[0]?.secret_name ?? null;
      return this.box.open(tx, ws, linked === null ? connectorSecretName(ws, connectorId) : namedSecretName(ws, linked), f.id, f.sealed);
    });
  }

  /** The decrypted value of a named config secret, or null when no such name is set. For the executor; no endpoint returns it. */
  async namedValue(tx: Transaction<DB>, ws: string, name: string): Promise<string | null> {
    return this.#call(async () => {
      const r = await sql<SealedRow>`select * from private.named_secret_value(${ws}::uuid, ${name})`.execute(tx);
      const f = sealedOf(r.rows[0]);
      return f ? this.box.open(tx, ws, namedSecretName(ws, name), f.id, f.sealed) : null;
    });
  }

  async #call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PlatformError) throw err;
      if (isPgError(err)) throw mapPgError(err);
      throw new PlatformError('internal', 'Internal error');
    }
  }
}
