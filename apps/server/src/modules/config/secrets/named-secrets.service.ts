import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigSecretSetRequestSchema, SECRET_NAME_RE, type SecretNameDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { SecretBox } from '../../../common/secrets/secret-box';
import { namedSecretName } from '../../../common/secrets/secret-names';
import { DbService } from '../../../db/db.service';
import { isPgError, mapPgError } from '../../../db/pg-errors';
import type { DB } from '../../../db/schema.generated';
import { writeAuditEntry } from '../../workspace/audit.service';
import { configAuditEntry, configGate, configWriteContext } from '../config-auth';

/** What a named secret is linked from: a connector or an inflow connection of the workspace. */
export type NamedSecretTarget = { connectorId: string } | { inflowConnectionId: string };

/**
 * Named secrets of a workspace (spec 2026-10-16 section 7): a value is set per environment by NAME (`wb secrets set LSQ_KEY --env qa`) and the
 * files only ever say `secret: { name }`. The value is sealed with `SecretBox` (the connector secrets' envelope encryption, AAD
 * `named:<ws>:<name>`) and stored by `private.set_named_secret`; connectors and inflow connections linked to the name resolve through it
 * (`SecretsService.value`, `InflowSecretStore.get`), so a set after a link is a rotation without a deploy.
 *
 * Write-only: no method returns a value, the value travels only as a bound parameter, the audit entry carries the name and the actor, and
 * every failure is rethrown without the driver's message (a `PlatformError`, else a bare `internal`) and without the value.
 * `wb_app` has no SELECT on `config_secret_names.secret_id`: `list` selects the other columns only.
 */
@Injectable()
export class NamedSecretsService {
  constructor(
    private readonly db: DbService,
    private readonly box: SecretBox,
  ) {}

  /** Sets (or rotates) the value. Needs the apply gate; a break-glass session is refused. Returns the listing entry, never the value. */
  set(ctx: TenantContext, name: string, value: string): Promise<SecretNameDTO> {
    return this.setFromRequest(ctx, name, { value });
  }

  /**
   * The route's entry: the raw name and body are checked AFTER the gate (a caller who may not set secrets learns nothing about the request
   * shape, and a refusal never echoes any of it), inside the same transaction.
   */
  async setFromRequest(ctx: TenantContext, rawName: unknown, rawBody: unknown): Promise<SecretNameDTO> {
    const ws = ctx.workspaceId;
    return guard(() =>
      this.db.withTenant(ctx, async (tx) => {
        const actor = await configGate(tx, ctx, 'apply');
        const name = checkName(rawName);
        const body = ConfigSecretSetRequestSchema.safeParse(rawBody);
        if (!body.success) throw new PlatformError('validation_failed', 'Invalid request', { issues: body.error.issues.map((i) => ({ code: i.code, path: i.path.map(String) })) });
        const value = body.data.value;
        const as = configWriteContext(ctx, actor);
        const id = randomUUID();
        const s = await this.box.seal(tx, ws, namedSecretName(ws, name), id, value);
        await sql`select private.set_named_secret(${ws}::uuid, ${name}, ${id}::uuid, ${s.dekVersion}::int, ${s.nonce}, ${s.ciphertext}, ${actor.userId}::uuid)`.execute(tx);
        await writeAuditEntry(tx, as, configAuditEntry(actor, { action: 'config.secret.set', targetType: 'secret', targetId: name, data: { name } }));
        const row = await tx.selectFrom('config_secret_names').select(['name', 'updated_by', 'updated_at']).where('workspace_id', '=', ws).where('name', '=', name).executeTakeFirstOrThrow();
        return toDto(row);
      }),
    );
  }

  /** The names set in the workspace (name order): the name, `set`, who changed it and when. Needs the read gate. */
  async list(ctx: TenantContext): Promise<SecretNameDTO[]> {
    return guard(() =>
      this.db.withTenant(ctx, async (tx) => {
        await configGate(tx, ctx, 'read');
        const rows = await tx.selectFrom('config_secret_names').select(['name', 'updated_by', 'updated_at']).where('workspace_id', '=', ctx.workspaceId).orderBy('name').execute();
        return rows.map(toDto);
      }),
    );
  }

  /**
   * Points a connector or an inflow connection at the named secret, inside the caller's transaction (the apply engine's), so a later
   * failure of that transaction takes the link with it. No gate: the caller has passed its own. A name that is not set, or a target not
   * in the workspace, is `not_found`; nothing is changed then.
   */
  async linkInTx(tx: Transaction<DB>, ws: string, target: NamedSecretTarget, name: string): Promise<void> {
    checkName(name);
    await guard(async () => {
      if ('connectorId' in target) await sql`select private.link_connector_secret(${ws}::uuid, ${target.connectorId}::uuid, ${name})`.execute(tx);
      else await sql`select private.link_inflow_secret(${ws}::uuid, ${target.inflowConnectionId}::uuid, ${name})`.execute(tx);
    });
  }
}

function checkName(name: unknown): string {
  if (typeof name !== 'string' || !SECRET_NAME_RE.test(name)) throw new PlatformError('validation_failed', 'A secret name is 1-64 characters: upper case letters, digits and _, starting with a letter');
  return name;
}

function toDto(r: { name: string; updated_by: string | null; updated_at: Date | string }): SecretNameDTO {
  return { name: r.name, set: true, updatedBy: r.updated_by, updatedAt: new Date(r.updated_at).toISOString() };
}

const log = new Logger('NamedSecrets');

/**
 * Rethrows without the driver's message or stack, which could hold a bound parameter. What is logged of an unexpected failure is the error's
 * name and, for a driver error, its SQLSTATE: never the message.
 */
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof PlatformError) throw err;
    const kind = err instanceof Error ? err.name : typeof err;
    if (isPgError(err)) {
      if (mapPgError(err).code === 'internal') log.error(`named secret operation failed: ${kind} sqlstate=${err.code}`);
      throw mapPgError(err);
    }
    log.error(`named secret operation failed: ${kind}`);
    throw new PlatformError('internal', 'Internal error');
  }
}
