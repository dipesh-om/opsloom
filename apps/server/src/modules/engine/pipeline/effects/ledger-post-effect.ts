import type { CellValue, CommitEffect, PipelineStepResult } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import { isExprValue } from '../../../../common/expr-value';
import type { DB } from '../../../../db/schema.generated';
import { ledgerExprSlots } from '../../../ledger/ledger-post-validate';
import { LedgerWorkflowPost, START_MOVE_ID, type WorkflowPostRequest, type WorkflowReverseRequest } from '../../../ledger/ledger-workflow-post';
import { buildRoot, type EngineRoot } from '../../roots';
import type { EngineRuleEnv } from '../../rule-support';
import type { PipelineContext } from '../pipeline-context';
import { checkRoot } from '../stages/checks.stage';
import { invalidDefinition } from '../../graph-check';
import type { EffectScope } from './commit-effects';
import { START_KEY } from './effects-validate';
import { renderValue } from './render-value';

// CE-L1 slice 5b: the `ledger_post` commit effect at run time. The engine renders the author's definition over the locked data
// (this file); `LedgerWorkflowPost` (modules/ledger) applies the ledger's policy and posts through the one writer, in the move's
// own transaction, so any refusal rolls the whole move back. A ledger_post runs after every other effect (publish refuses the
// rest), so the workspace ledger lock it takes comes last.

const MINOR_UNITS_RE = /^-?[1-9][0-9]{0,18}$/;

const refuse = (reason: string, message: string, effect: string): PlatformError => new PlatformError('validation_failed', message, { reason, effect });
const isLiteral = (v: unknown): boolean => typeof v === 'string' && !v.includes('{{') && !v.startsWith('$.');

/** The rendered effect: what the ledger is asked to post, and what the dry run shows. */
type EngineOwned = 'runId' | 'moveId' | 'source' | 'effectKey';
export type RenderedLedgerPost = Omit<WorkflowPostRequest, EngineOwned>;
export type RenderedLedgerReversal = Omit<WorkflowReverseRequest, EngineOwned>;

/** An amount is a signed integer in minor units: a string of digits, or a number that is exactly an integer. Never rounded, never zero. */
export function amountMinor(v: unknown, effect: string): string {
  if (typeof v === 'string' && MINOR_UNITS_RE.test(v)) return v;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v !== 0) return String(v);
  throw refuse('amount_not_integer_minor_units', `Effect "${effect}": an amount did not render to a non-zero integer in minor units`, effect);
}

/**
 * Renders the author's `ledger` config over `root`. `move_id` is also readable in the key template. Nothing is posted and the
 * ledger is not read, so this is the whole of what a dry run knows. Throws a `PlatformError` that never quotes a value.
 */
export function renderLedgerPost(e: CommitEffect, root: object, moveId: string, rules?: EngineRuleEnv): RenderedLedgerPost | RenderedLedgerReversal {
  const cfg = e.ledger;
  if (!cfg) throw invalidDefinition([{ level: 'error', code: 'effect_shape', message: `Effect "${e.key}" (ledger_post) has no ledger config` }]);
  const text = (v: unknown, name: string): string => {
    if (typeof v === 'string' && v.length > 0) return v;
    throw refuse('ledger_text_invalid', `Effect "${e.key}": ${name} did not render to text`, e.key);
  };
  const keyText = (name: string, v: string, label: string): string => {
    const k = renderValue(e, name, v, { ...root, move_id: moveId }, rules);
    return typeof k === 'number' && Number.isSafeInteger(k) ? String(k) : text(k, label);
  };
  const keyPart = cfg.key !== undefined ? keyText('ledger.key', cfg.key, 'the idempotency key') : e.key;
  if (cfg.kind === 'reversal') {
    const out: RenderedLedgerReversal = {
      kind: 'reversal',
      keyPart,
      reverses: keyText('ledger.reverses', cfg.reverses, 'the key to reverse'),
      reason: text(renderValue(e, 'ledger.reason', cfg.reason, root, rules), 'the reason'),
    };
    LedgerWorkflowPost.checkKeyPart(out.keyPart);
    LedgerWorkflowPost.checkKeyPart(out.reverses);
    return out;
  }
  const lines = cfg.lines.map((l, i) => ({
    account: text(renderValue(e, `ledger.lines.${i}.account`, l.account, root, rules), `the account of line ${i}`),
    bucket: l.bucket,
    amountMinor: amountMinor(renderValue(e, `ledger.lines.${i}.amount`, l.amount, root, rules), e.key),
    ...(l.currency !== undefined ? { currency: l.currency } : {}),
    templated: !isLiteral(isExprValue(l.account) ? null : l.account),
  }));
  const out: RenderedLedgerPost = { keyPart, lines, ensureAccounts: cfg.ensureAccounts === true };
  if (cfg.kind !== undefined) out.kind = cfg.kind;
  if (cfg.reason !== undefined) {
    const r = renderValue(e, 'ledger.reason', cfg.reason, root, rules);
    if (typeof r === 'string' && r.length > 0) out.reason = r;
    else if (r !== null && r !== '') throw refuse('ledger_text_invalid', `Effect "${e.key}": the reason did not render to text`, e.key);
  }
  if (cfg.effectiveAt !== undefined) out.effectiveAt = text(renderValue(e, 'ledger.effectiveAt', cfg.effectiveAt, root, rules), 'effectiveAt');
  LedgerWorkflowPost.check(out);
  return out;
}

/** Keys posted per transaction: two effects of one move that render the same key would otherwise silently replay each other. */
const POSTED = new WeakMap<object, Set<string>>();

/**
 * Runs a ledger_post: key `wf:{run_id}:{move_id}:{part}` where `move_id` is the run's `lock_version` at the start of the move
 * (the one the commit's compare-and-swap requires), or `'start'` for the start effects of a binding (they run before the first
 * move, which also begins at lock_version 0), so it is stable across a `RowChanged` retry or a redelivery that did not commit,
 * and new for every move. `source` holds references only. The actor is the workflow; `approvedBy` is never set.
 */
export async function runLedgerPost(tx: Transaction<DB>, scope: EffectScope, e: CommitEffect, root: object): Promise<{ id: string; message: string }> {
  const svc = scope.services.ledgerPost;
  if (!svc) throw invalidDefinition([{ level: 'error', code: 'ledger_post_unavailable', message: `Effect "${e.key}": the ledger is not available to this engine` }]);
  // start effects share the run's lock_version 0 with its first move, so they get their own move id (else equal key parts would collide)
  const moveId = scope.transition.key === START_KEY ? START_MOVE_ID : String(scope.run.lock_version);
  const rendered = renderLedgerPost(e, root, moveId, scope.rules);
  const mine = {
    runId: scope.run.id,
    moveId,
    effectKey: e.key,
    source: { kind: 'workflow', workflowId: scope.run.workflow_id, workflowKey: scope.workflowKey, versionId: scope.run.version_id, transitionKey: scope.transition.key, effectKey: e.key },
  };
  const out = rendered.kind === 'reversal' ? await svc.reverse(tx, scope.ctx, { ...rendered, ...mine }) : await svc.post(tx, scope.ctx, { ...rendered, ...mine });
  // a replay inside a live move is always abnormal (the key is unique per move and a committed move is answered before it runs)
  if (out.replayed) throw new PlatformError('conflict', `Effect "${e.key}": the ledger entry for this move already exists`, { reason: 'ledger_post_replayed', effect: e.key });
  const seen = POSTED.get(tx) ?? new Set<string>();
  POSTED.set(tx, seen);
  if (seen.has(out.key)) throw new PlatformError('conflict', `Effect "${e.key}": another ledger_post of this move rendered the same key`, { reason: 'ledger_key_duplicate', effect: e.key });
  seen.add(out.key);
  return { id: out.entryId, message: out.replayed ? `ledger entry #${out.seq} already posted (replayed)` : `${rendered.kind === 'reversal' ? 'reversed by' : 'posted'} ledger entry #${out.seq}` };
}

/**
 * The dry run's view of a ledger_post: a `skipped` step carrying what would be posted, rendered over the row the caller may see.
 * Writes nothing, takes no lock and reads no balance, so it cannot say a post would be refused for funds. A definition that does
 * not render is a `failed` step (the real move would fail the same way).
 */
export function plannedLedgerPostStep(e: CommitEffect, root: object, moveId: string, rules?: EngineRuleEnv): PipelineStepResult {
  const base = { stage: 'commit' as const, key: `effect:${e.key}`, durationMs: 0 };
  try {
    const r = renderLedgerPost(e, root, moveId, rules);
    return {
      ...base,
      status: 'skipped',
      message: 'dry run',
      planned: {
        emitOn: 'transition',
        target: 'ledger_post',
        inputs: {
          key: `${r.kind === 'down_payment' ? 'dp:' : ''}wf:{run_id}:${moveId}:${r.keyPart}`,
          ...(r.kind !== undefined ? { kind: r.kind } : {}),
          ...(r.reason !== undefined ? { reason: r.reason } : {}),
          ...(r.kind === 'reversal'
            ? { reverses: r.reverses }
            : {
                ...(r.effectiveAt !== undefined ? { effectiveAt: r.effectiveAt } : {}),
                lines: r.lines.map((l) => ({ account: l.account, bucket: l.bucket, amountMinor: l.amountMinor, ...(l.currency !== undefined ? { currency: l.currency } : {}) })),
              }),
        },
      },
    };
  } catch (err) {
    return { ...base, status: 'failed', message: err instanceof PlatformError ? err.message : 'a ledger_post could not be planned' };
  }
}

/** The expressions a ledger_post's condition and slots call (the rules a dry run must resolve). */
export const ledgerRuleExprs = (e: CommitEffect): unknown[] => [...(e.condition !== undefined && e.condition !== null ? [e.condition] : []), ...ledgerExprSlots(e).map((s) => s.expr)];

/**
 * The root a dry run renders a ledger_post over: the row as the CALLER may see it, with this move's mapped columns (only those
 * the caller already sees) and the new status laid over it, like the post-actions' plan. Effects of the same move are absent.
 */
export function plannedLedgerRoot(p: PipelineContext): EngineRoot {
  const base = checkRoot(p);
  const statusKey = p.table ? ([...p.table.columnsByKey.values()].find((c) => c.id === p.run.status_column_id)?.key ?? null) : null;
  const visible = p.row?.values ?? {};
  const mapped = Object.fromEntries(Object.entries(p.values.columns as Record<string, CellValue>).filter(([k]) => Object.hasOwn(visible, k)));
  const row = p.row ? ({ ...visible, ...mapped, ...(statusKey !== null ? { [statusKey]: p.toStateKey } : {}) } as Record<string, CellValue>) : null;
  return buildRoot({
    row,
    run: { ...base.run, state: p.toStateKey, context: { ...base.run.context, ...p.values.context } },
    input: p.input,
    actor: base.actor,
    now: base.now,
    calls: {},
    transition: { key: p.transition.key, name: p.transition.name },
    from: { key: p.fromStateKey, name: p.fromStateKey },
    to: { key: p.toStateKey, name: p.toStateKey },
  });
}
