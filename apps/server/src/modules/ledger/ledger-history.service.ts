import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { HISTORY_KEY_PREFIX, type LedgerLineInput, normalizePost } from './ledger-post-input';
import { writeAuditEntry } from '../workspace/audit.service';
import { LedgerPoster } from './ledger-poster';

/** One imported historical entry. `key` is the caller's own stable id of it; the ledger key is `hist:{key}`. */
export interface LedgerHistoryEntryInput {
  key: string;
  effectiveAt: string;
  lines: LedgerLineInput[];
  reason?: string;
  source?: Record<string, unknown>;
}

export interface LedgerHistoryResult {
  inserted: number;
  unchanged: number;
}

/** Most entries one call may carry (the same cap as the other history imports). */
export const LEDGER_HISTORY_MAX_ENTRIES = 500;

/**
 * (CE-L2) The write half of the ledger history import. The migration gate (window, key, batch) is the caller's; this checks the
 * rest: every entry is shape-checked before anything is written (the rest is caught in the one transaction), ordinary accounts are created on first use (system accounts must
 * exist), each entry is a `historical` posting (never in a balance), and the whole call is refused once the workspace is cut over
 * (the cut-over re-derives openings from the historical lines, so history may not move behind it).
 * The cut-over check runs after the first write: that write took the workspace counter row, which the cut-over also holds, so a
 * cut-over cannot commit between the check and the rest of the call.
 */
@Injectable()
export class LedgerHistoryService {
  constructor(private readonly poster: LedgerPoster) {}

  async importEntries(tx: Transaction<DB>, ctx: TenantContext, entries: LedgerHistoryEntryInput[]): Promise<LedgerHistoryResult> {
    if (entries.length < 1 || entries.length > LEDGER_HISTORY_MAX_ENTRIES) {
      throw new PlatformError('validation_failed', `A call takes 1 to ${LEDGER_HISTORY_MAX_ENTRIES} entries`, { reason: 'ledger_history_size' });
    }
    const inputs = entries.map((e) => ({ idempotencyKey: HISTORY_KEY_PREFIX + e.key, effectiveAt: e.effectiveAt, lines: e.lines, ...(e.reason === undefined ? {} : { reason: e.reason }), ...(e.source === undefined ? {} : { source: e.source }) }));
    const seen = new Set<string>();
    for (const i of inputs) {
      normalizePost(i, { historical: true });
      if (seen.has(i.idempotencyKey)) throw new PlatformError('validation_failed', 'The same key appears twice in one call', { reason: 'ledger_history_duplicate_key', key: i.idempotencyKey });
      seen.add(i.idempotencyKey);
    }
    await this.#assertNotCutOver(tx, ctx);
    // accounts are created on first use; each new one is audited (the entries' own audit rows carry the keys, not the creation)
    const wanted = [...new Set(inputs.flatMap((i) => i.lines.filter((l) => !l.account.startsWith('@')).map((l) => l.account)))];
    const known = new Set((await tx.selectFrom('ledger_accounts').select('key').where('workspace_id', '=', ctx.workspaceId).where('key', 'in', wanted).execute()).map((r) => r.key));
    for (const key of wanted.filter((k) => !known.has(k))) {
      const acc = await this.poster.ensureAccount(tx, ctx, { key, label: key });
      await writeAuditEntry(tx, ctx, { action: 'ledger.account.ensure', targetType: 'ledger_account', targetId: acc.id, data: { key, via: 'history_import' } });
    }
    let inserted = 0;
    let unchanged = 0;
    let checked = false;
    for (const i of inputs) {
      const r = await this.poster.postHistorical(tx, ctx, i);
      if (r.replayed) unchanged++;
      else inserted++;
      if (!r.replayed && !checked) {
        // the first write holds the counter row: a cut-over can no longer commit behind this check
        await this.#assertNotCutOver(tx, ctx);
        checked = true;
      }
    }
    return { inserted, unchanged };
  }

  async #assertNotCutOver(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
    const r = await sql<{ passed: boolean }>`
      select coalesce(cutover_at <= pg_catalog.clock_timestamp(), false) as passed from public.ledger_settings where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx);
    if (r.rows[0]?.passed) throw new PlatformError('conflict', 'The workspace is already cut over; history can no longer be imported', { reason: 'history_after_cutover' });
  }
}
