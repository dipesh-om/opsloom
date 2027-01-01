import { Injectable } from '@nestjs/common';
import type { LedgerCutoverRequest, LedgerCutoverResult } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { isPgError, mapPgError } from '../../db/pg-errors';
import { assertPermission } from '../tables/permission';
import { writeAuditEntry } from '../workspace/audit.service';
import { LedgerOpeningService } from './ledger-opening.service';
import { lockOpeningAccount } from './ledger-poster';

const ISO_US = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const conflict = (reason: string, message: string, extra: Record<string, unknown> = {}): PlatformError => new PlatformError('conflict', message, { reason, ...extra });

/**
 * The cut-over (design section 9): the one step after which openings are final. In ONE transaction it (1) takes the opening lock of
 * every account with a live opening, in account-id order, (2) holds the workspace's posting counter (`private.ledger_quiesce`), so no
 * live posting can commit behind the check, (3) re-derives each live opening from its own stored inputs and refuses
 * `cutover_opening_stale` (listing the accounts) unless every source hash still matches, and only then (4) sets `cutover_at`.
 * `at` is never later than the database's own clock (and defaults to it): the date is already in the past when it is set, so the freeze and
 * the commit-time opening checks apply at once and no recompute can commit behind the dry run. The date is not compared with the
 * openings' `asOf`; a cut-over before an opening's T is the operator's call.
 * The database freezes the date afterwards (`cutover_frozen`); the settings PUT cannot touch it (`ledger_cutover_via_service`).
 * Lock order is accounts, then counter: the same as a recompute, which locks its account and then posts.
 */
@Injectable()
export class LedgerCutoverService {
  constructor(
    private readonly db: DbService,
    private readonly openings: LedgerOpeningService,
  ) {}

  async cutOver(ctx: TenantContext, body: LedgerCutoverRequest): Promise<LedgerCutoverResult> {
    if (ctx.actor.kind !== 'user' || !ctx.actor.userId) throw new PlatformError('forbidden', 'The cut-over is done by a signed-in user');
    const ws = ctx.workspaceId;
    const at = body.at ? new Date(body.at) : null;
    if (at && (Number.isNaN(at.getTime()) || at.getTime() < Date.UTC(2000, 0, 1))) throw new PlatformError('validation_failed', 'at must be a time after 2000-01-01', { reason: 'effective_at_invalid' });
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ws, 'ledger_manage_settings');
      // the database clock decides, not this process's: a date still ahead of it would leave a window for openings to commit unchecked
      if (at && !(await sql<{ ok: boolean }>`select ${at.toISOString()}::timestamptz <= pg_catalog.clock_timestamp() as ok`.execute(tx)).rows[0]!.ok) {
        throw new PlatformError('validation_failed', 'at may not be in the future', { reason: 'effective_at_invalid' });
      }
      const st = (
        await sql<{ cutoverAt: string | null; passed: boolean }>`
          select to_char(cutover_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "cutoverAt", coalesce(cutover_at <= pg_catalog.clock_timestamp(), false) as passed
            from public.ledger_settings where workspace_id = ${ws}::uuid for update`.execute(tx)
      ).rows[0];
      if (st?.passed) {
        // final already; repeating the same instant (or none) is a no-op, anything else is the freeze
        if (body.at && new Date(body.at).getTime() !== new Date(st.cutoverAt!).getTime()) throw conflict('cutover_frozen', 'The workspace is already cut over', { cutoverAt: st.cutoverAt });
        return { cutoverAt: st.cutoverAt!, alreadyCutOver: true, accountsChecked: 0 };
      }
      const accounts = await this.openings.liveOpeningAccounts(tx, ws);
      for (const a of accounts) await lockOpeningAccount(tx, ws, a.id);
      await sql`select private.ledger_quiesce(${ws}::uuid)`.execute(tx);
      // an opening may have committed between the first read and the locks: the counter is ours now, so the list is final
      const locked = new Set(accounts.map((a) => a.id));
      const unchecked = (await this.openings.liveOpeningAccounts(tx, ws)).filter((a) => !locked.has(a.id));
      if (unchecked.length > 0) throw conflict('cutover_accounts_changed', 'An opening was added while the cut-over started; try again', { accounts: unchecked.map((a) => a.key) });
      const stale: { account: string; generation: number; reason: string }[] = [];
      for (const a of accounts) {
        const r = await this.openings.dryRun(tx, ws, a.key);
        if (!r.fresh) stale.push({ account: a.key, generation: r.generation, reason: r.reason ?? 'opening_source_changed' });
      }
      if (stale.length > 0) throw conflict('cutover_opening_stale', 'Recompute these openings, then cut over', { accounts: stale });
      if (!st) throw conflict('opening_settings_missing', 'Set the ledger settings before the cut-over');
      let cutoverAt: string;
      try {
        await sql.raw('savepoint ledger_cutover').execute(tx);
        cutoverAt = (await sql<{ c: string }>`update public.ledger_settings set cutover_at = coalesce(${at ? at.toISOString() : null}::timestamptz, pg_catalog.clock_timestamp()) where workspace_id = ${ws}::uuid
          returning to_char(cutover_at at time zone 'UTC', ${sql.raw(ISO_US)}) as c`.execute(tx)).rows[0]!.c;
        await sql.raw('release savepoint ledger_cutover').execute(tx);
      } catch (e) {
        await sql.raw('rollback to savepoint ledger_cutover').execute(tx);
        if (isPgError(e)) {
          const mapped = mapPgError(e);
          if (mapped.code === 'conflict' && !(mapped.details as { reason?: string } | undefined)?.reason) throw new PlatformError('conflict', mapped.message, { reason: mapped.message });
          throw mapped;
        }
        throw e;
      }
      await writeAuditEntry(tx, ctx, {
        action: 'ledger.cutover',
        targetType: 'ledger_settings',
        targetId: ws,
        data: { old: st.cutoverAt, cutoverAt, accounts: accounts.map((a) => a.key) },
      });
      return { cutoverAt, alreadyCutOver: false, accountsChecked: accounts.length };
    });
  }
}
