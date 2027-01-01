import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { isUuid, PAYMENT_KEY_ID_RE, type InstallPaymentConnectorBody, type InstallPaymentConnectorResult, type PaymentConnectorDto, type PaymentEnvironment, type PaymentEventDto, type PaymentProvider } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { SecretBox } from '../../../common/secrets/secret-box';
import { paymentPrevClientSecretName, paymentWebhookSecretName, sealedOf, type SealedRow } from '../../../common/secrets/secret-names';
import { ENV, type Env } from '../../../config/env';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { isPgError, mapPgError } from '../../../db/pg-errors';
import { assertPermission } from '../../tables/permission';
import { AuditService } from '../../workspace/audit.service';
import { IntegrationsRepo } from '../integrations.repo';
import { SecretsService } from '../secrets.service';
import { wakeBackfill } from './ledger-backfill';
import { ledgerConfigOf, PaymentLedger, type PaymentLedgerConfig } from './payment-ledger';
import { packBaseUrl } from './native-operations';
import { SEEDED_OPERATIONS } from './seeded-operations';

/** How long the replaced webhook secret / Cashfree client secret keeps working after a rotation. */
const ROTATION_OVERLAP_MS = 30 * 60 * 1000;
const CONNECTOR_TIMEOUT_MS = 15_000;

const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');
const invalid = (message: string): PlatformError => new PlatformError('invalid_config', message);

/** The non-secret key id, masked: Razorpay keeps its `rzp_test_` / `rzp_live_` prefix, Cashfree its first four characters. */
export function maskKeyId(provider: PaymentProvider, keyId: string): string {
  const tail = keyId.slice(-4);
  if (provider === 'razorpay') return `${keyId.startsWith('rzp_live_') ? 'rzp_live_' : 'rzp_test_'}…${tail}`;
  return `${keyId.slice(0, 4)}…${tail}`;
}

/** A Razorpay key id carries its environment: `rzp_test_` for sandbox, `rzp_live_` for live, and something after it. */
export function assertKeyMatchesEnvironment(provider: PaymentProvider, environment: PaymentEnvironment, keyId: string): void {
  if (provider !== 'razorpay') return;
  const prefix = environment === 'live' ? 'rzp_live_' : 'rzp_test_';
  if (!keyId.startsWith(prefix) || keyId.length <= prefix.length) throw invalid(`A ${environment} Razorpay key id starts with ${prefix}`);
}

/** Live money moves through a live connector: only the workspace owner may install one or change/remove it (SP1-02), on top of `manage_integrations`. */
async function assertOwner(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
  const userId = ctx.actor.userId;
  const row = userId
    ? await tx.selectFrom('workspace_members').select('role').where('workspace_id', '=', ctx.workspaceId).where('user_id', '=', userId).where('status', '=', 'active').where('role', '=', 'owner').executeTakeFirst()
    : undefined;
  if (!row) throw new PlatformError('forbidden', 'Only the workspace owner can manage a live payment connector');
}

interface PaymentConnectorListItem extends PaymentConnectorDto {}

/** Track H Task 4: install, list, rotate and remove payment connectors. Every method needs `manage_integrations`. */
@Injectable()
export class PaymentInstallService {
  constructor(
    private readonly db: DbService,
    private readonly repo: IntegrationsRepo,
    private readonly secrets: SecretsService,
    private readonly box: SecretBox,
    private readonly audit: AuditService,
    private readonly ledger: PaymentLedger,
    @Inject(ENV) private readonly env: Env,
  ) {}

  webhookUrl(connectorId: string): string {
    return `${this.env.PLATFORM_PUBLIC_URL.replace(/\/+$/, '')}/v1/integrations/webhooks/${connectorId}`;
  }

  async install(ctx: TenantContext, input: InstallPaymentConnectorBody): Promise<InstallPaymentConnectorResult> {
    // trimmed and charset-limited here as well as in the body schema (in-process callers), so a whitespace variant of a
    // client id can never slip past the unique index on `config.keyId`
    const body = { ...input, keyId: input.keyId.trim() };
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      if (body.environment === 'live') {
        await assertOwner(tx, ctx);
        if (!this.env.PAYMENTS_ALLOW_LIVE) throw invalid('Live payment connectors are not enabled on this platform');
      }
      if (!PAYMENT_KEY_ID_RE.test(body.keyId)) throw invalid('The key id may only contain letters, digits, _ and - (at most 128 characters)');
      assertKeyMatchesEnvironment(body.provider, body.environment, body.keyId);
      const razorpay = body.provider === 'razorpay';
      try {
        const conn = await this.repo.insertConnector(
          tx,
          ctx.workspaceId,
          {
            key: `pay_${body.provider}_${randomBytes(4).toString('hex')}`,
            name: body.name,
            description: null,
            baseUrl: packBaseUrl(this.env, body.provider, body.environment),
            authType: razorpay ? 'basic' : 'api_key_header',
            authConfig: razorpay ? { username: body.keyId } : { header: 'x-client-secret' },
            // `x-api-version` is not stored: the executor sets it from CASHFREE_API_VERSION on every call (like the base URL)
            defaultHeaders: razorpay ? {} : { 'x-client-id': body.keyId },
            timeoutMs: CONNECTOR_TIMEOUT_MS,
          },
          ctx.actor.userId,
        );
        await this.secrets.set(tx, ctx.workspaceId, conn.id, body.secret);
        const pc = await tx
          .insertInto('payment_connectors')
          .values({ workspace_id: ctx.workspaceId, connector_id: conn.id, provider: body.provider, environment: body.environment, config: JSON.stringify({ keyId: body.keyId }) })
          .returning(['created_at'])
          .executeTakeFirstOrThrow();
        for (const v of SEEDED_OPERATIONS[body.provider]) await this.repo.insertOperation(tx, ctx.workspaceId, conn.id, v);
        const webhookSecret = razorpay ? generateWebhookSecret() : undefined;
        if (webhookSecret) await this.putWebhookSecret(tx, ctx.workspaceId, conn.id, 'current', webhookSecret, null);
        await this.audit.write(tx, ctx, { action: 'payment_connector.installed', targetType: 'connector', targetId: conn.id, data: { provider: body.provider, environment: body.environment } });
        const url = this.webhookUrl(conn.id);
        return {
          id: conn.id,
          provider: body.provider,
          environment: body.environment,
          name: conn.name,
          keyIdHint: maskKeyId(body.provider, body.keyId),
          webhookUrl: url,
          createdAt: toIso(pc.created_at),
          webhook: { url, ...(webhookSecret ? { secret: webhookSecret } : {}) },
        };
      } catch (err) {
        throw mapSafely(err);
      }
    });
  }

  list(ctx: TenantContext): Promise<PaymentConnectorDto[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const rows = await tx
        .selectFrom('payment_connectors as pc')
        .innerJoin('connectors as c', (j) => j.onRef('c.workspace_id', '=', 'pc.workspace_id').onRef('c.id', '=', 'pc.connector_id'))
        .select(['pc.connector_id', 'pc.provider', 'pc.environment', 'pc.config', 'pc.created_at', 'c.name'])
        .where('pc.workspace_id', '=', ctx.workspaceId)
        .orderBy('pc.created_at', 'desc')
        .orderBy('pc.connector_id')
        .execute();
      return rows.map((r) => ({
        id: r.connector_id,
        provider: r.provider as PaymentProvider,
        environment: r.environment as PaymentEnvironment,
        name: r.name,
        keyIdHint: keyIdOf(r.config) === null ? null : maskKeyId(r.provider as PaymentProvider, keyIdOf(r.config) as string),
        webhookUrl: this.webhookUrl(r.connector_id),
        createdAt: toIso(r.created_at),
      }));
    });
  }

  /** `GET .../:id/events`: the connector's latest webhook deliveries, newest first (payloads scrubbed on the way out). */
  listEvents(ctx: TenantContext, id: string, limit: number): Promise<PaymentEventDto[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      await this.#find(tx, ctx.workspaceId, id, false); // a read: no row lock against rotation or webhooks
      const rows = await tx
        .selectFrom('payment_events')
        .select(['id', 'request_id', 'event_key', 'outcome', 'received_at'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('connector_id', '=', id)
        .orderBy('received_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit)
        .execute();
      return rows.map((e) => ({
        id: e.id,
        requestId: e.request_id,
        eventKey: e.event_key,
        outcome: e.outcome as PaymentEventDto['outcome'],
        receivedAt: toIso(e.received_at),
        payload: {}, // the console shows time, event and outcome only; the payload stays server-side
      }));
    });
  }

  /** `PUT .../:id/secret`. Cashfree keeps the replaced client secret valid for 30 minutes; Razorpay's key secret is replaced outright. */
  setSecret(ctx: TenantContext, id: string, secret: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const pc = await this.#find(tx, ctx.workspaceId, id);
      if (pc.environment === 'live') await assertOwner(tx, ctx);
      try {
        if (pc.provider === 'cashfree') {
          const current = await this.secrets.value(tx, ctx.workspaceId, id);
          if (current) await this.putPrevClientSecret(tx, ctx.workspaceId, id, current, new Date(Date.now() + ROTATION_OVERLAP_MS));
        }
        await this.secrets.set(tx, ctx.workspaceId, id, secret);
      } catch (err) {
        throw mapSafely(err);
      }
      await this.audit.write(tx, ctx, { action: 'connector.secret_set', targetType: 'connector', targetId: id });
    });
  }

  /** `POST .../:id/webhook-secret` (Razorpay): a new secret, shown once; the old one keeps verifying for 30 minutes. */
  rotateWebhookSecret(ctx: TenantContext, id: string): Promise<{ url: string; secret: string }> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const pc = await this.#find(tx, ctx.workspaceId, id);
      if (pc.environment === 'live') await assertOwner(tx, ctx);
      if (pc.provider !== 'razorpay') throw invalid('Only Razorpay webhook secrets are generated here: Cashfree signs with the client secret');
      const next = generateWebhookSecret();
      try {
        const cur = await this.getWebhookSecret(tx, ctx.workspaceId, id, 'current');
        if (cur) await this.putWebhookSecret(tx, ctx.workspaceId, id, 'prev', cur, new Date(Date.now() + ROTATION_OVERLAP_MS));
        await this.putWebhookSecret(tx, ctx.workspaceId, id, 'current', next, null);
      } catch (err) {
        throw mapSafely(err);
      }
      await this.audit.write(tx, ctx, { action: 'payment_connector.webhook_secret_rotated', targetType: 'connector', targetId: id });
      return { url: this.webhookUrl(id), secret: next };
    });
  }

  /** CE-L5a: the connector's ledger accounts (null: it posts nothing). Config only: account keys and a bucket key. */
  getLedger(ctx: TenantContext, id: string): Promise<PaymentLedgerConfig | null> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      if (!isUuid(id)) throw notFound();
      const r = await tx.selectFrom('payment_connectors').select('config').where('workspace_id', '=', ctx.workspaceId).where('connector_id', '=', id).executeTakeFirst();
      if (!r) throw notFound();
      return ledgerConfigOf(r.config);
    });
  }

  /**
   * CE-L5a: sets (or, with null, clears) the ledger accounts a connector posts captured payments to. Money configuration: it needs
   * `manage_integrations` AND `ledger_post`, the workspace owner for a live connector, and is audited with the keys. Razorpay and Cashfree connectors (PAY-GAP-2: capture posting only; refunds and the catch-up of
   * already-paid requests are Razorpay only).
   */
  setLedger(ctx: TenantContext, id: string, cfg: PaymentLedgerConfig | null): Promise<PaymentLedgerConfig | null> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      await assertPermission(tx, ctx.workspaceId, 'ledger_post');
      const pc = await this.#find(tx, ctx.workspaceId, id);
      if (pc.environment === 'live') await assertOwner(tx, ctx);
      if (cfg !== null) {
        if (pc.provider !== 'razorpay' && pc.provider !== 'cashfree') throw invalid('Posting payments to the ledger is not available for this payment provider');
        await this.ledger.validate(tx, ctx.workspaceId, cfg);
      }
      await sql`update public.payment_connectors set config = ${cfg === null ? sql`config - 'ledger'` : sql`jsonb_set(config, '{ledger}', ${JSON.stringify(cfg)}::jsonb, true)`} where workspace_id = ${ctx.workspaceId}::uuid and connector_id = ${id}::uuid`.execute(tx);
      await this.audit.write(tx, ctx, { action: 'payment_connector.ledger_set', targetType: 'connector', targetId: id, data: cfg === null ? { cleared: true } : { clearingAccount: cfg.clearingAccount, revenueAccount: cfg.revenueAccount, bucket: cfg.bucket } });
      // CE-L5d: requests paid before the accounts were set are posted by the catch-up (one run, which continues itself while there is more)
      if (cfg !== null) await wakeBackfill(tx, ctx.workspaceId, id, `set:${ctx.requestId}`);
      return cfg;
    });
  }

  /** The O connector, its operations, the payment rows and every Vault secret go together (FK cascade and triggers). */
  remove(ctx: TenantContext, id: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const pc = await this.#find(tx, ctx.workspaceId, id);
      if (pc.environment === 'live') await assertOwner(tx, ctx);
      await this.repo.deleteConnector(tx, ctx.workspaceId, id);
      await this.audit.write(tx, ctx, { action: 'payment_connector.deleted', targetType: 'connector', targetId: id, data: { provider: pc.provider } });
    });
  }

  /** The secrets a webhook may be signed with: the current one, then the previous one while its overlap lasts. */
  async webhookSecrets(tx: Transaction<DB>, ws: string, id: string): Promise<string[]> {
    const out: string[] = [];
    for (const slot of ['current', 'prev'] as const) {
      const s = await this.getWebhookSecret(tx, ws, id, slot);
      if (s) out.push(s);
    }
    return out;
  }

  /** The client secrets a Cashfree webhook may be signed with: the current one, then the replaced one while its overlap lasts. */
  async clientSecrets(tx: Transaction<DB>, ws: string, id: string): Promise<string[]> {
    const out: string[] = [];
    const cur = await this.secrets.value(tx, ws, id);
    if (cur) out.push(cur);
    try {
      const r = await sql<SealedRow>`select * from private.payment_client_prev_secret_get(${ws}::uuid, ${id}::uuid)`.execute(tx);
      const f = sealedOf(r.rows[0]);
      if (f) out.push(await this.box.open(tx, ws, paymentPrevClientSecretName(id), f.id, f.sealed));
    } catch (err) {
      throw mapSafely(err);
    }
    return out;
  }

  async #find(tx: Transaction<DB>, ws: string, id: string, lock = true): Promise<{ provider: string; environment: string }> {
    if (!isUuid(id)) throw notFound();
    const q = tx.selectFrom('payment_connectors').select(['provider', 'environment']).where('workspace_id', '=', ws).where('connector_id', '=', id);
    const r = await (lock ? q.forUpdate() : q).executeTakeFirst();
    if (!r) throw notFound();
    return r;
  }

  private async putWebhookSecret(tx: Transaction<DB>, ws: string, id: string, slot: 'current' | 'prev', secret: string, expires: Date | null): Promise<void> {
    const rowId = randomUUID();
    const s = await this.box.seal(tx, ws, paymentWebhookSecretName(ws, id, slot), rowId, secret);
    await sql`select private.payment_webhook_secret_put(${ws}::uuid, ${id}::uuid, ${slot}::text, ${rowId}::uuid, ${s.dekVersion}::int, ${s.nonce}, ${s.ciphertext}, ${expires}::timestamptz)`.execute(tx);
  }

  private async getWebhookSecret(tx: Transaction<DB>, ws: string, id: string, slot: 'current' | 'prev'): Promise<string | null> {
    const r = await sql<SealedRow>`select * from private.payment_webhook_secret_get(${ws}::uuid, ${id}::uuid, ${slot}::text)`.execute(tx);
    const f = sealedOf(r.rows[0]);
    return f ? this.box.open(tx, ws, paymentWebhookSecretName(ws, id, slot), f.id, f.sealed) : null;
  }

  private async putPrevClientSecret(tx: Transaction<DB>, ws: string, id: string, secret: string, expires: Date): Promise<void> {
    const rowId = randomUUID();
    const s = await this.box.seal(tx, ws, paymentPrevClientSecretName(id), rowId, secret);
    await sql`select private.payment_client_prev_secret_put(${ws}::uuid, ${id}::uuid, ${rowId}::uuid, ${s.dekVersion}::int, ${s.nonce}, ${s.ciphertext}, ${expires}::timestamptz)`.execute(tx);
  }
}

/** 32 random bytes, base64url (43 characters). */
const generateWebhookSecret = (): string => randomBytes(32).toString('base64url');

function keyIdOf(config: unknown): string | null {
  const k = (config as { keyId?: unknown } | null)?.keyId;
  return typeof k === 'string' && k !== '' ? k : null;
}

const toIso = (d: unknown): string => (d instanceof Date ? d : new Date(String(d))).toISOString();

/** A PlatformError stays; a driver error becomes its mapped code without the driver's message (it could carry a value). */
function mapSafely(err: unknown): PlatformError {
  if (err instanceof PlatformError) return err;
  if (isPgError(err)) return mapPgError(err);
  throw err;
}
