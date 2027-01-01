import { Injectable } from '@nestjs/common';
import {
  isUuid,
  type LedgerAccountCreatedDTO,
  type LedgerAccountCreateRequest,
  type LedgerBucketCreateRequest,
  type LedgerBucketDTO,
  type LedgerBucketUpdateRequest,
  type LedgerSettingsDTO,
  type LedgerSettingsPutRequest,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { isPgError, mapPgError } from '../../db/pg-errors';
import { assertPermission } from '../tables/permission';
import { DOWN_PAYMENT_BUCKET, textIsStorable } from './ledger-post-input';
import { writeAuditEntry } from '../workspace/audit.service';

const BUCKET_COLS = sql`id, key, label, currency, allow_negative as "allowNegative", archived_at is not null as archived`;

/** Database refusals (PT409 and friends) become platform errors whose details carry the reason, like the poster's. */
function mapDb(e: unknown): never {
  if (!isPgError(e)) throw e;
  if (e.code === '23505') throw new PlatformError('conflict', 'ledger_bucket_key_taken', { reason: 'ledger_bucket_key_taken' });
  const mapped = mapPgError(e);
  if (mapped.code === 'conflict' && !(mapped.details as { reason?: string } | undefined)?.reason) throw new PlatformError('conflict', mapped.message, { reason: mapped.message });
  throw mapped;
}

/** The bucket that holds down payments (`DOWN_PAYMENT_BUCKET`) may never go negative: an over-application or a reversal after a partial application must be refused, not shown as a debt. */
function assertDownPaymentNoNegative(key: string, allowNegative: boolean): void {
  if (key === DOWN_PAYMENT_BUCKET && allowNegative) throw new PlatformError('validation_failed', 'The down_payment bucket cannot allow negative balances', { reason: 'ledger_down_payment_bucket_negative' });
}

/** Bucket CRUD and the ledger settings: `ledger_manage_buckets` / `ledger_manage_settings`, audited with old and new values. */
@Injectable()
export class LedgerAdminService {
  constructor(private readonly db: DbService) {}

  /** A plain account. `@` keys are the engine's (system accounts); an existing key is never reused or relabelled. Audit: the key only (a label can be personal data). */
  async createAccount(ctx: TenantContext, body: LedgerAccountCreateRequest): Promise<LedgerAccountCreatedDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_manage_settings');
      // validated after the permission check: a caller without the gate always gets 403, whatever the body
      if (body.key.startsWith('@')) throw new PlatformError('validation_failed', 'Keys starting with @ are system accounts', { reason: 'ledger_account_system_key' });
      if (body.key.includes(',') || body.key !== body.key.trim()) throw new PlatformError('validation_failed', 'Account keys may not contain a comma or start or end with whitespace', { reason: 'ledger_key_invalid' });
      for (const v of [body.key, body.label]) if (!textIsStorable(v)) throw new PlatformError('validation_failed', 'Account keys and labels are 1 to 200 storable characters', { reason: 'ledger_key_invalid' });
      const r = await sql<{ id: string }>`
        insert into public.ledger_accounts (workspace_id, key, label, system)
        values (${ctx.workspaceId}::uuid, ${body.key}, ${body.label}, false)
        on conflict (workspace_id, key) do nothing returning id`.execute(tx);
      const row = r.rows[0];
      if (!row) throw new PlatformError('conflict', 'ledger_account_exists', { reason: 'ledger_account_exists' });
      await writeAuditEntry(tx, ctx, { action: 'ledger.account.create', targetType: 'ledger_account', targetId: row.id, data: { new: { key: body.key } } });
      return { key: body.key, label: body.label, system: false };
    });
  }

  async createBucket(ctx: TenantContext, body: LedgerBucketCreateRequest): Promise<LedgerBucketDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_manage_buckets');
      assertDownPaymentNoNegative(body.key, body.allowNegative);
      let row: LedgerBucketDTO;
      try {
        row = await this.savepointed(tx, async () => {
          const r = await sql<LedgerBucketDTO>`
            insert into public.ledger_buckets (workspace_id, key, label, currency, allow_negative)
            values (${ctx.workspaceId}::uuid, ${body.key}, ${body.label}, ${body.currency}, ${body.allowNegative})
            returning ${BUCKET_COLS}`.execute(tx);
          return r.rows[0]!;
        });
      } catch (e) {
        mapDb(e);
      }
      await writeAuditEntry(tx, ctx, { action: 'ledger.bucket.create', targetType: 'ledger_bucket', targetId: row.id, data: { new: row } });
      return row;
    });
  }

  async updateBucket(ctx: TenantContext, id: string, body: LedgerBucketUpdateRequest): Promise<LedgerBucketDTO> {
    if (!isUuid(id)) throw new PlatformError('not_found', 'Not found');
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_manage_buckets');
      const old = (await sql<LedgerBucketDTO>`select ${BUCKET_COLS} from public.ledger_buckets where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid for update`.execute(tx)).rows[0];
      if (!old) throw new PlatformError('not_found', 'Not found');
      const label = body.label ?? old.label;
      const allowNegative = body.allowNegative ?? old.allowNegative;
      assertDownPaymentNoNegative(old.key, allowNegative);
      const archived = body.archived ?? old.archived;
      if (label === old.label && allowNegative === old.allowNegative && archived === old.archived) return old; // nothing to change: no write, no audit row
      if (archived && !old.archived) {
        // the database lets a used bucket be archived (its reversals still post); through the API, move or settle what it holds first
        const held = await sql`select 1 from public.ledger_balances where workspace_id = ${ctx.workspaceId}::uuid and bucket_id = ${id}::uuid and balance_minor <> 0 limit 1`.execute(tx);
        if (held.rows.length > 0) throw new PlatformError('conflict', 'ledger_bucket_has_balances', { reason: 'ledger_bucket_has_balances' });
      }
      let row = old;
      try {
        row = await this.savepointed(tx, async () => {
          const r = await sql<LedgerBucketDTO>`
            update public.ledger_buckets
               set label = ${label}, allow_negative = ${allowNegative},
                   archived_at = ${archived ? sql`coalesce(archived_at, now())` : sql`null`}
             where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid
            returning ${BUCKET_COLS}`.execute(tx);
          return r.rows[0]!;
        });
      } catch (e) {
        mapDb(e);
      }
      await writeAuditEntry(tx, ctx, { action: 'ledger.bucket.update', targetType: 'ledger_bucket', targetId: id, data: { old, new: row } });
      return row;
    });
  }

  async getSettings(ctx: TenantContext): Promise<LedgerSettingsDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_read');
      return this.readSettings(tx, ctx.workspaceId);
    });
  }

  async putSettings(ctx: TenantContext, body: LedgerSettingsPutRequest): Promise<LedgerSettingsDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_manage_settings');
      const old = await this.readSettings(tx, ctx.workspaceId, true);
      // the cut-over date is the cut-over service's alone (it proves the openings are final first); a PUT may only repeat it
      const sameCutover = body.cutoverAt === undefined || (body.cutoverAt === null ? null : new Date(body.cutoverAt).getTime()) === (old.cutoverAt === null ? null : new Date(old.cutoverAt).getTime());
      if (!sameCutover) throw new PlatformError('conflict', 'The cut-over date is set by POST /ledger/cutover', { reason: 'ledger_cutover_via_service' });
      try {
        await this.savepointed(tx, async () => {
          await sql`
            insert into public.ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys)
            values (${ctx.workspaceId}::uuid, ${body.settlementBucketKey}, ${sql.val(body.outstandingBucketKeys)}::text[])
            on conflict (workspace_id) do update
              set settlement_bucket_key = excluded.settlement_bucket_key, outstanding_bucket_keys = excluded.outstanding_bucket_keys`.execute(tx);
        });
      } catch (e) {
        mapDb(e);
      }
      const next = await this.readSettings(tx, ctx.workspaceId);
      await writeAuditEntry(tx, ctx, { action: 'ledger.settings', targetType: 'ledger_settings', targetId: ctx.workspaceId, data: { old, new: next } });
      return next;
    });
  }

  /** `lock`: row lock held to commit, so two concurrent PUTs audit the value they actually replaced. */
  private async readSettings(tx: Transaction<DB>, ws: string, lock = false): Promise<LedgerSettingsDTO> {
    const r = await sql<LedgerSettingsDTO>`
      select settlement_bucket_key as "settlementBucketKey", outstanding_bucket_keys as "outstandingBucketKeys",
             to_char(cutover_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cutoverAt"
        from public.ledger_settings where workspace_id = ${ws}::uuid ${lock ? sql`for update` : sql``}`.execute(tx);
    return r.rows[0] ?? { settlementBucketKey: null, outstandingBucketKeys: [], cutoverAt: null };
  }

  /** A refused statement must not poison the surrounding transaction (the audit write after it, or the caller's retry). */
  private async savepointed<T>(tx: Transaction<DB>, fn: () => Promise<T>): Promise<T> {
    await sql.raw('savepoint ledger_admin').execute(tx);
    try {
      const v = await fn();
      await sql.raw('release savepoint ledger_admin').execute(tx);
      return v;
    } catch (e) {
      await sql.raw('rollback to savepoint ledger_admin').execute(tx);
      await sql.raw('release savepoint ledger_admin').execute(tx);
      throw e;
    }
  }
}
