import { Injectable, Logger } from '@nestjs/common';
import { isUuid, parseSensitiveCell, type CellValue, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { isVisible, MASKABLE_TYPES } from '../../common/access/column-levels';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound, PlatformError } from '../../common/errors';
import { tryGetRequestContext, type TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { MetricsService } from '../health/metrics.service';
import { RateLimitService, type RateLimitOpts } from '../ratelimit/ratelimit.service';
import { TableCatalog } from '../tables/table-catalog';
import { tableRef } from '../tables/ddl/physical';
import { writeAuditEntry } from '../workspace/audit.service';
import { PermissionService } from '../workspace/permission.service';
import { Inject } from '@nestjs/common';
import { SensitiveValueService } from '../../common/secrets/sensitive-value.service';
import { toCell } from './row-mapper';
import { masksForRows } from './row-masks';
import { rowSatisfiesPredicate } from './row-queries';

// CE-A3 A3.3b (docs/architecture/design/ce-a3-unmask-endpoint.md): reveal ONE masked cell, with a written reason, audit first.

/** Reveals an hour / a day per user, and a day per workspace (a fixed ceiling; lowering it per workspace is a follow-up). */
export const UNMASK_LIMITS = {
  hour: { capacity: 30, refillPerMinute: 30 / 60 },
  day: { capacity: 200, refillPerMinute: 200 / 1440 },
  workspaceDay: { capacity: 1000, refillPerMinute: 1000 / 1440 },
  /** Denial rows an actor can add to the audit log: past this a refusal is still answered but not recorded. */
  denials: { capacity: 20, refillPerMinute: 20 / 60 },
} as const satisfies Record<string, RateLimitOpts>;

export const REASON_MIN = 10;
export const REASON_MAX = 500;

type Cause = 'missing_permission' | 'mfa_required' | 'rate_limited' | 'invalid_reason';

/** A refusal at steps 3 to 5: the rolled-back work is gone, so the caller writes `data.unmask_denied` on its own. */
class Denied extends PlatformError {
  constructor(readonly cause: Cause, code: ConstructorParameters<typeof PlatformError>[0], message: string, details?: Record<string, unknown>) {
    super(code, message, details);
  }
}

interface Resolved {
  table: TableMeta;
  value: CellValue;
  canUnmask: boolean;
  twoFactor: boolean;
}

const digits = (s: string): string => s.replace(/\D/g, '');
const alnum = (s: string): string => s.replace(/[^\p{L}\p{N}]/gu, '');

/** The text forms of a cell that a reason must not repeat (case-insensitive; digit-only and letter/digit-only forms too). */
function valueForms(value: CellValue): string[] {
  const text = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : JSON.stringify(value);
  return [...new Set([text.toLowerCase(), digits(text), alnum(text).toLowerCase()])].filter((f) => f.length > 0);
}

/**
 * Does the reason carry the value: the whole value in any form (forms of 4+ characters), or for forms of 6+ characters
 * its last four characters. Shorter values are not checked, so an ordinary word does not reject a reason.
 */
export function reasonLeaksValue(reason: string, value: CellValue): boolean {
  if (value === null || value === undefined) return false;
  const haystacks = [reason.toLowerCase(), digits(reason), alnum(reason).toLowerCase()];
  return valueForms(value).some((f) => {
    if (f.length < 4) return false;
    const needles = f.length >= 6 ? [f, f.slice(-4)] : [f];
    return haystacks.some((h) => needles.some((n) => h.includes(n)));
  });
}

@Injectable()
export class UnmaskService {
  readonly #logger = new Logger('UnmaskService');

  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly rowAccess: RowAccessPort,
    private readonly limits: RateLimitService,
    private readonly permissions: PermissionService,
    private readonly metrics: MetricsService,
    private readonly vault: SensitiveValueService,
  ) {}

  #count(outcome: 'ok' | 'refused' | 'denied' | 'rate_limited' | 'invalid_reason'): void {
    this.metrics.counter({ name: 'wb_unmask_total', help: 'Unmask attempts by outcome', labelNames: ['outcome'] }).inc({ outcome });
  }

  /**
   * Steps 1 and 2 (404 / 400, no audit) and the facts step 3 and the second factor need, all read in `tx`: the access is
   * resolved with `effectiveAccessIn` (uncached, so a level or row-scope change committed since the first pass counts), and the
   * row is read `for share`, so a concurrent delete or update waits for the audit transaction that calls this last.
   */
  async #resolve(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, rowId: string, key: string, open: boolean): Promise<Resolved> {
    if (!this.rowAccess.effectiveAccessIn) throw new PlatformError('internal', 'The access port cannot resolve access inside a transaction');
    const access = await this.rowAccess.effectiveAccessIn(tx, ctx.actor, table.table.id);
    if (!access.actions.includes('view')) throw notFound();
    const { rel, guard } = tableRef(table);
    const rec = (await sql<Record<string, unknown>>`select * from ${rel} where ${guard} and id = ${rowId}::uuid for share`.execute(tx)).rows[0];
    if (!rec) throw notFound();
    if (!(await rowSatisfiesPredicate(tx, table, access.rowPredicate.view ?? null, rowId))) throw notFound();
    const col = table.columnsByKey.get(key);
    if (!col || col.deletedAt || col.isSystem || col.calc || !MASKABLE_TYPES.has(col.type)) throw notFound();
    // A sensitive cell is never shown in clear by a read, whatever the level, so a reader at read or edit level (who sees its mask) may
    // reveal it too, with the permission, a reason and the audit entry; a hidden column stays closed. Any other type is revealed only where masked.
    const visible = isVisible(access.columns, key);
    if (visible && col.type !== 'sensitive') throw new PlatformError('not_masked', 'That value is not masked for you.');
    // the row's state locks lower a mask to hidden (`masksForRows`): no entry means nothing the reader may reveal
    const maskedColumns = visible ? { ...access.maskedColumns, [key]: col.mask ?? { kind: 'last', n: 4 } } : access.maskedColumns;
    const masks = (await masksForRows(tx, table, { ...access, maskedColumns }, [rec])).get(rowId);
    if (!masks || !Object.hasOwn(masks, key)) throw notFound();
    const held = await this.permissions.permissionsIn(tx, ctx);
    const twoFactor = (await sql<{ on: boolean }>`select private.caller_has_two_factor() as on`.execute(tx)).rows[0]?.on === true;
    // SP-CB-01: a sensitive cell holds a vault token; the plain value is opened only for a holder of the permission, inside the audit
    // transaction, and goes nowhere else
    const canUnmask = held.includes('unmask_data');
    let value: CellValue = null;
    if (col.type === 'sensitive') {
      // the vault is opened only in the authoritative pass (`open`), after the permission, second factor and rate-limit gates
      if (canUnmask && open) {
        const token = parseSensitiveCell(rec[col.physicalName])?.token;
        const plain = token ? await this.vault.unmask(tx, ctx.workspaceId, token) : null;
        if (plain === null) throw notFound();
        value = plain;
      }
    } else value = toCell(col, rec[col.physicalName]);
    return { table, value, canUnmask, twoFactor };
  }

  async unmask(ctx: TenantContext, tableId: string, rowId: string, key: string, reason: string): Promise<{ value: CellValue }> {
    const actor = ctx.actor;
    const aal = tryGetRequestContext()?.jwt?.aal ?? 'aal1';
    const base = { tableId, rowId, columnKey: key, actorKind: actor.kind, aal };
    // step 0: a person on a session. Keys, the engine and break-glass readers never unmask (they read a mask as hidden anyway)
    if (actor.kind !== 'user' || !actor.userId || actor.apiKeyId || actor.breakGlass) {
      this.#count('refused');
      throw new PlatformError('forbidden', 'Not allowed');
    }
    const userId = actor.userId;
    const withMeta = <T>(fn: (tx: Transaction<DB>, table: TableMeta) => Promise<T>): Promise<T> =>
      this.catalog.withMeta((f) => this.db.withTenant(ctx, f), [tableId], (tx, metas) => fn(tx, metas.get(tableId)!), { workspaceId: ctx.workspaceId });

    try {
      if (!isUuid(rowId)) throw notFound();
      // pass one: checks 1 to 3 and the second factor, then the limits. The authoritative pass below resolves access, the row and
      // the permission again inside the audit transaction (nothing cached), so a change committed in between is honoured
      const pre = await withMeta((tx, table) => this.#resolve(tx, ctx, table, rowId, key, false));
      if (!pre.canUnmask) throw new Denied('missing_permission', 'missing_permission', 'You need the unmask permission.', { permission: 'unmask_data' });
      if (pre.twoFactor && aal !== 'aal2') throw new Denied('mfa_required', 'mfa_required', 'A second factor is required to reveal a value.');
      await this.#takeLimits(ctx.workspaceId, userId);
      const value = await withMeta(async (tx, table) => {
        const now = await this.#resolve(tx, ctx, table, rowId, key, true);
        if (!now.canUnmask) throw new Denied('missing_permission', 'missing_permission', 'You need the unmask permission.', { permission: 'unmask_data' });
        const text = reason.trim();
        if (text.length < REASON_MIN || text.length > REASON_MAX || reasonLeaksValue(text, now.value)) {
          throw new Denied('invalid_reason', 'invalid_reason', `Give a reason of ${REASON_MIN} to ${REASON_MAX} characters that does not contain the value.`);
        }
        // audit first: if this insert throws the transaction rolls back and the value is never returned
        await writeAuditEntry(tx, ctx, { action: 'data.unmask', targetType: 'row', targetId: rowId, data: { ...base, reason: text } });
        return now.value;
      });
      this.#count('ok');
      return { value };
    } catch (e) {
      if (e instanceof Denied) {
        this.#count(e.cause === 'rate_limited' ? 'rate_limited' : e.cause === 'invalid_reason' ? 'invalid_reason' : 'denied');
        await this.#recordDenial(ctx, userId, { ...base, cause: e.cause });
      } else if (e instanceof PlatformError && (e.code === 'not_found' || e.code === 'not_masked')) {
        this.#count('refused');
      }
      throw e;
    }
  }

  /** Hour, day, then the workspace day; a later refusal gives the earlier tokens back. */
  async #takeLimits(ws: string, userId: string): Promise<void> {
    const taken: [string, RateLimitOpts][] = [];
    const steps: [string, RateLimitOpts][] = [
      [`unmask:h:${userId}`, UNMASK_LIMITS.hour],
      [`unmask:d:${userId}`, UNMASK_LIMITS.day],
      ['unmask:ws', UNMASK_LIMITS.workspaceDay],
    ];
    let wait = 0;
    // every bucket is asked, so Retry-After is the larger wait (design §3); a refusal gives back what the others took
    for (const [bucket, opts] of steps) {
      const r = await this.limits.take(ws, bucket, opts);
      if (r.allowed) taken.push([bucket, opts]);
      else wait = Math.max(wait, r.retryAfterSeconds);
    }
    if (wait === 0) return;
    for (const [b, o] of taken) await this.limits.refund(ws, b, o);
    throw new Denied('rate_limited', 'rate_limited', 'Too many reveals. Try again later.', { retryAfterSeconds: wait });
  }

  /** `data.unmask_denied` in its own transaction, itself rate limited per actor; a failure here never replaces the refusal. */
  async #recordDenial(ctx: TenantContext, userId: string, data: Record<string, unknown>): Promise<void> {
    try {
      const slot = await this.limits.take(ctx.workspaceId, `unmaskdeny:${userId}`, UNMASK_LIMITS.denials);
      if (!slot.allowed) return;
      await this.db.withTenant(ctx, (tx) => writeAuditEntry(tx, ctx, { action: 'data.unmask_denied', targetType: 'row', targetId: String(data.rowId), data }));
    } catch (err) {
      this.#logger.error({ err }, 'failed to write data.unmask_denied');
    }
  }
}
