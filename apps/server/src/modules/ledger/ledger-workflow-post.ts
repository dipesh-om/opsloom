import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { writeAuditEntry } from '../workspace/audit.service';
import { LedgerPoster } from './ledger-poster';

/** The engine namespaces the author's key part, so a key is unique per move whatever the author wrote. */
export const workflowKey = (runId: string, moveId: string, part: string, kind?: WorkflowPostKind): string =>
  `${kind === 'down_payment' ? 'dp:' : ''}wf:${runId}:${moveId}:${part}`;
/** The entry kinds an effect may author with lines (a reversal has its own request; a refund is for internal producers only). */
export type WorkflowPostKind = 'posting' | 'transfer' | 'down_payment';
/** Most characters of the author's key part: `wf:<uuid>:<move>:` is at most 60, the poster's limit is 300. */
export const KEY_PART_MAX = 200;

export interface WorkflowPostLine {
  account: string;
  bucket: string;
  amountMinor: string;
  currency?: string;
  /** The account key came out of a template or an expression (not written literally in the definition). */
  templated: boolean;
}

/** The move id of a run's start effects: they run before any transition, at the same lock_version as its first move. */
export const START_MOVE_ID = 'start';

/** What the engine's `ledger_post` effect hands the ledger after it rendered the author's definition over the locked data. */
export interface WorkflowPostRequest {
  runId: string;
  /** The run's `lock_version` when the move started: the same for a retry of the same move, new for every move. */
  moveId: string;
  /** The author's key part (rendered), or the effect key. */
  keyPart: string;
  effectKey: string;
  lines: WorkflowPostLine[];
  /** Absent = `posting`. A `down_payment` is keyed `dp:wf:...` (the poster requires the `dp:` prefix for that kind). */
  kind?: WorkflowPostKind;
  reason?: string;
  effectiveAt?: string;
  ensureAccounts: boolean;
  /** References only (ids and keys), never row data. */
  source: Record<string, unknown>;
}

/** A rendered `kind: 'reversal'`: which post of this run to undo, and why. */
export interface WorkflowReverseRequest {
  runId: string;
  moveId: string;
  keyPart: string;
  effectKey: string;
  kind: 'reversal';
  /** The key part the post was made under, in any move of this run. */
  reverses: string;
  reason: string;
  source: Record<string, unknown>;
}

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}): PlatformError =>
  new PlatformError('validation_failed', message, { reason, ...extra });

/**
 * The runtime half of the engine `ledger_post` effect (CE-L1 slice 5b): the policy around the one ledger writer. The engine renders
 * the effect; this checks what a template could have produced, namespaces the idempotency key, optionally creates ordinary
 * accounts, and posts through `LedgerPoster` in the caller's transaction (the move's own, so a refusal rolls the move back).
 */
@Injectable()
export class LedgerWorkflowPost {
  constructor(private readonly poster: LedgerPoster) {}

  static checkKeyPart(part: string): void {
    if (part.length < 1 || part.length > KEY_PART_MAX) throw refuse('ledger_key_invalid', `The idempotency key part is 1 to ${KEY_PART_MAX} characters`);
  }

  /** The checks that need no database; also what a dry run applies to say a post could not be planned. */
  static check(req: Pick<WorkflowPostRequest, 'keyPart' | 'lines' | 'ensureAccounts'>): void {
    LedgerWorkflowPost.checkKeyPart(req.keyPart);
    for (const l of req.lines) {
      // a template can never reach a system account (`@...`), whatever it renders: system accounts are written literally or not at all
      if (l.templated && l.account.startsWith('@')) throw refuse('ledger_account_system', 'A templated account may not name a system account');
      if (req.ensureAccounts && l.account.startsWith('@')) throw refuse('ledger_account_system', 'ensureAccounts never creates a system account');
    }
  }

  async post(tx: Transaction<DB>, ctx: TenantContext, req: WorkflowPostRequest): Promise<{ entryId: string; seq: string; replayed: boolean; key: string }> {
    LedgerWorkflowPost.check(req);
    const key = workflowKey(req.runId, req.moveId, req.keyPart, req.kind);
    if (req.ensureAccounts) await this.ensure(tx, ctx, req);
    let r;
    try {
      r = await this.poster.post(tx, ctx, {
        idempotencyKey: key,
        ...(req.kind !== undefined ? { kind: req.kind } : {}),
        lines: req.lines.map((l) => ({
          account: l.account,
          bucket: l.bucket,
          amountMinor: l.amountMinor,
          ...(l.currency !== undefined ? { currency: l.currency } : {}),
        })),
        source: req.source,
        runId: req.runId,
        ...(req.reason !== undefined ? { reason: req.reason } : {}),
        ...(req.effectiveAt !== undefined ? { effectiveAt: req.effectiveAt } : {}),
      });
    } catch (err) {
      // the unknown account / bucket key may be a rendered row value the firing user cannot see: say which kind, never the value
      if (err instanceof PlatformError && err.code === 'validation_failed') {
        const reason = (err.details as { reason?: string } | undefined)?.reason;
        if (reason === 'ledger_account_unknown' || reason === 'ledger_bucket_unknown') throw refuse(reason, err.message, { effect: req.effectKey });
      }
      throw err;
    }
    return { entryId: r.entry.id, seq: r.entry.seq, replayed: r.replayed, key };
  }

  /**
   * Reverses the newest post this run made under the key part `reverses`. Only the newest: when it is already reversed the move is refused
   * (`ledger_already_reversed`), so a second revert never falls back to an older post of the same key. A post of another run, a manual
   * entry, an opening or a payment is never found, because the run's own keys are the only ones looked up.
   */
  async reverse(tx: Transaction<DB>, ctx: TenantContext, req: WorkflowReverseRequest): Promise<{ entryId: string; seq: string; replayed: boolean; key: string }> {
    const original = await this.newestPost(tx, ctx, req.runId, req.reverses);
    if (original === null) throw refuse('ledger_reversal_not_found', 'This run has no ledger post under the key to reverse', { effect: req.effectKey });
    const key = workflowKey(req.runId, req.moveId, req.keyPart);
    const r = await this.poster.reverse(tx, ctx, { entryId: original, idempotencyKey: key, reason: req.reason, source: req.source, runId: req.runId });
    return { entryId: r.entry.id, seq: r.entry.seq, replayed: r.replayed, key };
  }

  /** By exact key (every move id the run has had), so the unique key index serves it and a part that contains `:` cannot match another. */
  private async newestPost(tx: Transaction<DB>, ctx: TenantContext, runId: string, part: string): Promise<string | null> {
    const r = await sql<{ id: string }>`
      with moves as (
        select generate_series(0, r.lock_version)::text as move from public.workflow_runs r where r.workspace_id = ${ctx.workspaceId}::uuid and r.id = ${runId}::uuid
        union all select ${START_MOVE_ID}::text
      )
      select e.id from moves m cross join (values (''), ('dp:')) p(prefix)
      join public.ledger_entries e on e.workspace_id = ${ctx.workspaceId}::uuid and e.idempotency_key = p.prefix || 'wf:' || ${runId}::text || ':' || m.move || ':' || ${part}::text
      where e.kind <> 'reversal'
      order by e.seq desc limit 1`.execute(tx);
    return r.rows[0]?.id ?? null;
  }

  /** Creates the ordinary accounts the lines name and that do not exist yet, each audited with the run and effect that caused it. */
  private async ensure(tx: Transaction<DB>, ctx: TenantContext, req: WorkflowPostRequest): Promise<void> {
    for (const account of [...new Set(req.lines.map((l) => l.account))].sort()) {
      const have = await tx
        .selectFrom('ledger_accounts')
        .select('id')
        .where('workspace_id', '=', ctx.workspaceId)
        .where('key', '=', account)
        .executeTakeFirst();
      if (have) continue;
      const made = await this.poster.ensureAccount(tx, ctx, {
        key: account,
        label: account,
      });
      await writeAuditEntry(tx, ctx, {
        action: 'ledger.account.ensure',
        targetType: 'ledger_account',
        targetId: made.id,
        data: {
          accountKey: account,
          runId: req.runId,
          effectKey: req.effectKey,
          workflow: req.source.workflowKey ?? null,
        },
      });
    }
  }
}
