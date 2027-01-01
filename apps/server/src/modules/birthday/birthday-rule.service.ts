import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { BirthdayRuleSchema, type BirthdayRule, type BirthdayScheme } from '@wb/types';
import { type Transaction, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { PlatformError } from '../../common/errors';
import { systemContext, type TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { NotificationDeliveryService } from '../integrations/delivery/delivery.service';
import { SystemSchedulers } from '../jobs/system-schedulers';
import { LedgerPoster } from '../ledger/ledger-poster';
import { compileFilters } from '../rows/query/filter-compiler';
import { validTimezone } from '../tables/birthday-rule-check';
import { tableRef } from '../tables/ddl/physical';
import { TableCatalog } from '../tables/table-catalog';
import { writeAuditEntry } from '../workspace/audit.service';

/** Counts only: a log line or a result never holds a name, a phone number or a date of birth. */
export interface BirthdayCounts {
  considered: number;
  posted: number;
  messaged: number;
  /** Already waived this year (the key exists). */
  skipped: number;
  /** A waiver posted with no message: the person has no usable contact. */
  noContact: number;
  failed: number;
}
const zero = (): BirthdayCounts => ({ considered: 0, posted: 0, messaged: 0, skipped: 0, noContact: 0, failed: 0 });
const add = (a: BirthdayCounts, b: BirthdayCounts): BirthdayCounts => ({
  considered: a.considered + b.considered,
  posted: a.posted + b.posted,
  messaged: a.messaged + b.messaged,
  skipped: a.skipped + b.skipped,
  noContact: a.noContact + b.noContact,
  failed: a.failed + b.failed,
});

/** An error code and the ledger's reason key, never a message: a database error can quote a value. */
const failureCode = (e: unknown): string => (e instanceof PlatformError ? `${e.code}${typeof (e.details as { reason?: unknown } | undefined)?.reason === 'string' ? ` ${(e.details as { reason: string }).reason}` : ''}` : 'error');

const PAGE = 200;
const DEFAULT_TZ = 'Asia/Kolkata';
/** Tables per page of the tick's keyset sweep; the sweep goes on until a page is short, so no table is left out. */
const TABLES_PER_PAGE = 500;
const ROW_ID = /\{\{\s*rowId\s*\}\}/g;
const NAME = /\{\{\s*name\s*\}\}/g;

/** The year, month and day of `now` in `tz`. */
export function localDate(now: Date, tz: string): { year: number; month: number; day: number } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day) };
}
const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** The `MM-DD` dates of birth that are today's birthdays: a Feb 29 birthday falls on Feb 28 (default) or Mar 1 in a common year. */
export function birthdayMonthDays(d: { year: number; month: number; day: number }, feb29: 'feb28' | 'mar1'): string[] {
  const md = `${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
  const out = [md];
  if (!isLeap(d.year) && ((feb29 === 'feb28' && md === '02-28') || (feb29 === 'mar1' && md === '03-01'))) out.push('02-29');
  return out;
}

/**
 * Q19: the birthday rule (docs/reference/features/rules.md, "Birthday rule"). A table with an enabled `settings.birthdayRule` is swept by the
 * `wb_birthday` tick: each person whose birthday is today in the rule's timezone, whose scheme has an enabled entry and who matches
 * `eligible`, gets one system waiver in the ledger and one CE-I1 message, in the same transaction, under a key per person and year.
 * A repeat finds the key and does nothing, so a re-run, a second tick or a retry never doubles either. Every choice is config.
 */
@Injectable()
export class BirthdayRuleService implements OnModuleInit {
  readonly #logger = new Logger('BirthdayRule');

  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    private readonly poster: LedgerPoster,
    private readonly deliveries: NotificationDeliveryService,
    private readonly schedulers: SystemSchedulers,
  ) {}

  onModuleInit(): void {
    this.schedulers.registerHandler('wb_birthday', async () => void (await this.tick()));
  }

  /** Every table with an enabled rule, in every active workspace. A table that fails does not stop the others. */
  async tick(now: Date = new Date(), pageSize: number = TABLES_PER_PAGE): Promise<BirthdayCounts> {
    let total = zero();
    let seen = 0;
    let after: { workspace_id: string; table_id: string } | null = null;
    for (;;) {
      const cursor: { workspace_id: string; table_id: string } | null = after;
      const tables: { workspace_id: string; table_id: string }[] = await this.db.withQueue('birthday', async (tx) =>
        (await sql<{ workspace_id: string; table_id: string }>`select workspace_id::text, table_id::text from private.birthday_rule_tables(${pageSize}::int, ${cursor?.workspace_id ?? null}::uuid, ${cursor?.table_id ?? null}::uuid)`.execute(tx)).rows,
      );
      for (const t of tables) {
        try {
          total = add(total, await this.runTable(t.workspace_id, t.table_id, now));
        } catch (e) {
          total.failed++;
          this.#logger.error(`birthday rule: a table failed (${failureCode(e)})`);
        }
      }
      seen += tables.length;
      if (tables.length < pageSize) break;
      after = tables[tables.length - 1]!;
    }
    const tables = { length: seen };
    this.#logger.log(`birthday rule tick: tables ${tables.length}, posted ${total.posted}, messaged ${total.messaged}, skipped ${total.skipped}, failed ${total.failed}`);
    return total;
  }

  async runTable(workspaceId: string, tableId: string, now: Date = new Date()): Promise<BirthdayCounts> {
    const requestId = `birthday:${randomUUID()}`;
    const ctx = systemContext(workspaceId, requestId);
    const loaded = await this.db.withWorker(workspaceId, requestId, async (tx) => {
      const meta = await this.catalog.load(tx, tableId, { workspaceId });
      return { meta, rule: BirthdayRuleSchema.safeParse(meta.table.settings.birthdayRule) };
    });
    if (!loaded.rule.success || !loaded.rule.data.enabled || loaded.meta.table.archivedAt) return zero();
    const rule = loaded.rule.data;
    const col = (key: string) => {
      const c = loaded.meta.columnsByKey.get(key);
      return c && c.deletedAt === null ? c.physicalName : null;
    };
    const dob = col(rule.dobColumn);
    const schemeCol = col(rule.schemeColumn);
    const contact = col(rule.contactColumn);
    const nameCol = rule.nameColumn ? col(rule.nameColumn) : null;
    if (!dob || !schemeCol || !contact || (rule.nameColumn && !nameCol)) {
      this.#logger.warn('birthday rule: a configured column is gone; the rule is skipped');
      return { ...zero(), failed: 1 };
    }
    const tz = rule.timezone ?? (await this.#workspaceTz(workspaceId, requestId));
    const today = localDate(now, tz);
    const days = birthdayMonthDays(today, rule.feb29);
    const { rel, guard } = tableRef(loaded.meta);
    let counts = zero();
    let after: string | null = null;
    for (;;) {
      const page: { id: string; scheme: string | null; contact: string | null; name: string | null }[] = await this.db.withWorker(workspaceId, requestId, async (tx) => {
        const eligible = rule.eligible ? sql`and ${compileFilters(loaded.meta, rule.eligible, { tz, now, alias: 'r' })}` : sql``;
        return (
          await sql<{ id: string; scheme: string | null; contact: string | null; name: string | null }>`
            select r.id::text as id, r.${sql.id(schemeCol)}::text as scheme, r.${sql.id(contact)}::text as contact, ${nameCol ? sql`r.${sql.id(nameCol)}::text` : sql`null::text`} as name
              from ${rel} r
             where ${guard} and r.archived_at is null and to_char(r.${sql.id(dob)}, 'MM-DD') = any(${days}::text[])
               ${after ? sql`and r.id > ${after}::uuid` : sql``} ${eligible}
             order by r.id limit ${PAGE}`.execute(tx)
        ).rows;
      });
      for (const p of page) {
        counts.considered++;
        const s = p.scheme === null ? undefined : (Object.hasOwn(rule.schemes, p.scheme) ? rule.schemes[p.scheme] : undefined);
        if (!s || !s.enabled) continue;
        try {
          counts = add(counts, await this.#one(ctx, tableId, rule, s, today.year, p));
        } catch (e) {
          counts.failed++;
          this.#logger.error(`birthday rule: a person failed (${failureCode(e)})`);
        }
      }
      if (page.length < PAGE) break;
      after = page[page.length - 1]!.id;
    }
    return counts;
  }

  /** The rule's timezone when omitted: the workspace's `settings.timezone` if it is a valid zone, else Asia/Kolkata. */
  async #workspaceTz(workspaceId: string, requestId: string): Promise<string> {
    const tz = await this.db.withWorker(workspaceId, requestId, async (tx) => (await sql<{ tz: string | null }>`select settings ->> 'timezone' as tz from public.workspaces where id = ${workspaceId}::uuid`.execute(tx)).rows[0]?.tz ?? null);
    return tz && validTimezone(tz) ? tz : DEFAULT_TZ;
  }

  /** One person: the waiver and the message in one transaction; a refusal of either rolls both back. */
  async #one(ctx: TenantContext, tableId: string, rule: BirthdayRule, s: BirthdayScheme, year: number, p: { id: string; contact: string | null; name: string | null }): Promise<BirthdayCounts> {
    const key = `birthday:${tableId}:${p.id}:${year}`;
    const w = s.waiver;
    const amount = w.amount.kind === 'fixed' ? BigInt(w.amount.minor) : BigInt(w.amount.days) * BigInt(w.amount.dailyRateMinor);
    const account = w.account.replace(ROW_ID, p.id);
    return this.db.withWorker(ctx.workspaceId, ctx.requestId, async (tx) => {
      if (w.ensureAccounts) for (const a of [account, w.counterAccount]) await this.#ensure(tx, ctx, a, key);
      // a key already used this year is a skip whatever the lines were: a config change the same day must not turn into a failure every tick
      if (await tx.selectFrom('ledger_entries').select('id').where('workspace_id', '=', ctx.workspaceId).where('idempotency_key', '=', key).executeTakeFirst()) return { ...zero(), skipped: 1 };
      const posted = await this.poster.post(tx, ctx, {
        idempotencyKey: key,
        lines: [
          { account, bucket: w.bucket, amountMinor: amount.toString(), ...(w.currency ? { currency: w.currency } : {}) },
          { account: w.counterAccount, bucket: w.bucket, amountMinor: (-amount).toString(), ...(w.currency ? { currency: w.currency } : {}) },
        ],
        reason: w.reason,
        source: { kind: 'birthday', tableId, rowId: p.id, year },
      });
      if (posted.replayed) return { ...zero(), skipped: 1 };
      await writeAuditEntry(tx, ctx, { action: 'birthday.waiver', targetType: 'ledger_entry', targetId: posted.entry.id, data: { tableId, rowId: p.id, year } });
      const out = { ...zero(), posted: 1 };
      const to = p.contact?.trim();
      if (!to) return { ...out, noContact: 1 };
      const body = s.message.body.replace(NAME, () => (p.name ?? '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 120));
      try {
        await this.deliveries.enqueue(tx, ctx, { channel: s.message.channel, to, ...(s.message.subject ? { subject: s.message.subject } : {}), body, purpose: 'birthday', idempotencyKey: key });
      } catch (e) {
        // a contact the channel cannot use (4xx before anything is queued) leaves the waiver; anything else rolls both back
        if (e instanceof PlatformError && e.code === 'validation_failed') return { ...out, noContact: 1 };
        throw e;
      }
      return { ...out, messaged: 1 };
    });
  }

  async #ensure(tx: Transaction<DB>, ctx: TenantContext, account: string, key: string): Promise<void> {
    if (account.startsWith('@')) return;
    const have = await tx.selectFrom('ledger_accounts').select('id').where('workspace_id', '=', ctx.workspaceId).where('key', '=', account).executeTakeFirst();
    if (have) return;
    const made = await this.poster.ensureAccount(tx, ctx, { key: account, label: account });
    await writeAuditEntry(tx, ctx, { action: 'ledger.account.ensure', targetType: 'ledger_account', targetId: made.id, data: { accountKey: account, source: 'birthday', key } });
  }
}
