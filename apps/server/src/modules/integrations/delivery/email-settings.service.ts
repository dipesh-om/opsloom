import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { EmailSettings, EmailSettingsPut, EmailSettingsSecurity, EmailSettingsTestClass } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { maskUsername, relayRulesFromEnv, validateRelay, type RelayRules } from '../../../common/mail/relay-validation';
import type { TenantContext } from '../../../common/request-context';
import { SecretBox } from '../../../common/secrets/secret-box';
import { emailSmtpSecretName } from '../../../common/secrets/secret-names';
import { DbService } from '../../../db/db.service';
import { isPgError, mapPgError } from '../../../db/pg-errors';
import type { DB } from '../../../db/schema.generated';
import { RateLimitService } from '../../ratelimit/ratelimit.service';
import { assertPermission } from '../../tables/permission';
import { AuditService } from '../../workspace/audit.service';
import { CHANNEL_SENDER } from '../channels/sender.port';
import type { ChannelSender } from '../channels/sender.types';

/** PUT and DELETE also share a per-workspace budget (the route has the per-caller one). */
const WORKSPACE_WRITE_BUCKET = { capacity: 30, refillPerMinute: 30 / 60 };

interface Row {
  host: string;
  port: number;
  security: string;
  username: string | null;
  from_address: string;
  has_password: boolean | null;
  revision: number;
  last_test_at: Date | string | null;
  last_test_class: string | null;
  updated_at: Date | string;
  updated_by: string | null;
}

const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

/**
 * A workspace's own SMTP relay (A7). `manage_integrations` for everything. Rows hold the non-secret part; the password is sealed with
 * `SecretBox` and stored through the `set/clear_email_smtp_secret` wrappers (wb_service + membership only; no endpoint, audit row or
 * log line ever carries it, and a save never connects).
 */
@Injectable()
export class EmailSettingsService {
  readonly #rules: RelayRules = relayRulesFromEnv(process.env);

  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
    private readonly box: SecretBox,
    @Inject(CHANNEL_SENDER) private readonly sender: ChannelSender,
  ) {}

  get(ctx: TenantContext): Promise<EmailSettings> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      return this.#view(tx, ctx.workspaceId);
    });
  }

  put(ctx: TenantContext, body: EmailSettingsPut): Promise<EmailSettings> {
    return this.#guard(() =>
      this.db.withTenant(ctx, async (tx) => {
        await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
        const host = validateRelay(body, this.#rules); // after the permission check: a caller without it learns nothing about the rules
        const cur = (await sql<Row>`select host, port, security, username, from_address, has_password, revision, last_test_at, last_test_class, updated_at, updated_by
          from public.workspace_email_settings where workspace_id = ${ctx.workspaceId}::uuid for update`.execute(tx)).rows[0];
        const username = body.username === undefined ? (cur?.username ?? null) : body.username;
        const connectionChanged = cur !== undefined && (cur.host !== host || cur.port !== body.port || cur.security !== body.security || cur.username !== username);
        // the stored password is only ever re-used for the connection it was given for: a changed host could otherwise be made to receive it
        if (body.password === undefined && connectionChanged && cur.has_password === true) {
          throw new PlatformError('validation_failed', 'Enter the password again: the host, port, username or security changed', { field: 'password', reason: 'password_required' });
        }
        await this.#budget(ctx); // spent only by a request that gets as far as writing
        const clearTest = cur === undefined || connectionChanged;
        await sql`insert into public.workspace_email_settings as e (workspace_id, host, port, security, username, from_address, updated_by)
          values (${ctx.workspaceId}::uuid, ${host}, ${body.port}, ${body.security}, ${username}, ${body.from.trim()}, ${ctx.actor.userId}::uuid)
          on conflict (workspace_id) do update set host = excluded.host, port = excluded.port, security = excluded.security, username = excluded.username,
            from_address = excluded.from_address, updated_by = excluded.updated_by,
            last_test_at = case when ${clearTest}::boolean then null else e.last_test_at end, last_test_class = case when ${clearTest}::boolean then null else e.last_test_class end`.execute(tx);
        let credentialChanged = false;
        if (typeof body.password === 'string') {
          const id = randomUUID();
          const s = await this.box.seal(tx, ctx.workspaceId, emailSmtpSecretName(ctx.workspaceId), id, body.password);
          await sql`select private.set_email_smtp_secret(${ctx.workspaceId}::uuid, ${id}::uuid, ${s.dekVersion}::int, ${s.nonce}, ${s.ciphertext})`.execute(tx);
          credentialChanged = true;
        } else if (body.password === null && cur?.has_password === true) {
          await sql`select private.clear_email_smtp_secret(${ctx.workspaceId}::uuid)`.execute(tx);
          credentialChanged = true;
        }
        // audit.updated: no username (an access key id), never a password; the scrub also drops any key that looks like one
        await this.audit.write(tx, ctx, {
          action: 'email_settings.updated',
          targetType: 'email_settings',
          targetId: ctx.workspaceId,
          data: { host, port: body.port, security: body.security, from: body.from.trim(), credentialChanged },
        });
        return this.#view(tx, ctx.workspaceId);
      }),
    );
  }

  /** Back to the deployment's sender; the sealed password goes with the row (trigger). */
  clear(ctx: TenantContext): Promise<EmailSettings> {
    return this.#guard(() =>
      this.db.withTenant(ctx, async (tx) => {
        await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
        await this.#budget(ctx);
        const gone = await sql`delete from public.workspace_email_settings where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx);
        if (Number(gone.numAffectedRows ?? 0) > 0) {
          await this.audit.write(tx, ctx, { action: 'email_settings.cleared', targetType: 'email_settings', targetId: ctx.workspaceId, data: {} });
        }
        return this.#view(tx, ctx.workspaceId);
      }),
    );
  }

  async #budget(ctx: TenantContext): Promise<void> {
    const b = await this.limits.take(ctx.workspaceId, 'route:email-settings-write-ws', WORKSPACE_WRITE_BUCKET);
    if (!b.allowed) throw new PlatformError('rate_limited', 'Too many changes to the email settings: try again later.', { retryAfterSeconds: b.retryAfterSeconds });
  }

  async #view(tx: Transaction<DB>, ws: string): Promise<EmailSettings> {
    const r = (await sql<Row>`select host, port, security, username, from_address, has_password, revision, last_test_at, last_test_class, updated_at, updated_by
      from public.workspace_email_settings where workspace_id = ${ws}::uuid`.execute(tx)).rows[0];
    if (!r) {
      const deployment = this.sender.supports('email');
      return { configured: deployment, source: deployment ? 'deployment' : 'none', host: null, port: null, security: null, username: null, from: null, hasPassword: false, revision: null, updatedAt: null, updatedBy: null, lastTest: null };
    }
    return {
      configured: true,
      source: 'workspace',
      host: r.host,
      port: r.port,
      security: r.security as EmailSettingsSecurity,
      username: maskUsername(r.username),
      from: r.from_address,
      hasPassword: r.has_password === true,
      revision: r.revision,
      updatedAt: iso(r.updated_at),
      updatedBy: r.updated_by,
      lastTest: r.last_test_at && r.last_test_class ? { at: iso(r.last_test_at), ok: r.last_test_class === 'ok', errorClass: r.last_test_class as EmailSettingsTestClass } : null,
    };
  }

  /** The secret travels only as a bound parameter; no failure carries the driver's text (it could echo a statement). */
  async #guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PlatformError) throw err;
      if (isPgError(err)) throw mapPgError(err);
      throw new PlatformError('internal', 'Internal error');
    }
  }
}
