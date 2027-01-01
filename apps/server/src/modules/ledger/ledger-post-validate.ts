import { LedgerPostConfigSchema, type CommitEffect, type LedgerPostingConfig, type Problem } from '@wb/types';
import { isExprValue } from '../../common/expr-value';
import { isObject } from '../../common/is-object';
import { DOWN_PAYMENT_BUCKET, parseMinorUnits } from './ledger-post-input';

/**
 * The ledger facts the publish-time checks of a `ledger_post` (CE-L1 slice 5a) need; the validate service loads them. This file is pure: runtime
 * (slice 5b) re-checks everything the poster checks, these are the mistakes that can be found without running the move.
 */
export interface LedgerEnv {
  /** Bucket key → currency and whether it is archived. */
  buckets: Map<string, { currency: string; archived: boolean }>;
  /** Of the accounts the effects name literally, the keys that exist (system `@` accounts included). */
  accounts: Set<string>;
}

export const EMPTY_LEDGER_ENV: LedgerEnv = { buckets: new Map(), accounts: new Set() };

const err = (code: string, message: string, path: string): Problem => ({ level: 'error', code, message, path });

/** A value with no `{{…}}` token and no `$.` copy: it is what it says, so it can be checked without running anything. */
const isLiteral = (v: unknown): v is string => typeof v === 'string' && !v.includes('{{') && !v.startsWith('$.');

/**
 * The engine prefixes the author's key part with `wf:{run_id}:{move_id}:`, so it is unique per move whatever the author writes.
 * A part that is only `{{now}}` or only a caller's `{{input.*}}` adds nothing the author controls (the caller would choose the key).
 */
const BARE_KEY_RE = /^\s*\{\{\s*(now|input(\.[^}]*)?)\s*\}\}\s*$/;
/** `open:`, `openrev:` and `manual:` belong to the opening and manual-request services, the `pay:` key (source kind `payment`) and the `refund:` key (entry kind `refund`) to the payments module. Nothing enforces that reservation by itself: a workflow's keys can never collide with them only because the engine always prefixes the author's part with `wf:` (see `workflowKey`; tested in payment-ledger.spec.ts). */
const RESERVED_KEY_RE = /^(open|openrev|manual):/;
const ACCOUNT_KEY_MAX = 200;

export const isLedgerPost = (e: { kind?: unknown }): boolean => e.kind === 'ledger_post';

/** The `{expr}` rule slots of a ledger_post effect (account, amount, effectiveAt), with their path below the effect. */
export function ledgerExprSlots(e: Pick<CommitEffect, 'kind' | 'ledger'>): { suffix: string; expr: unknown }[] {
  if (e.kind !== 'ledger_post' || !isObject(e.ledger)) return [];
  const cfg = e.ledger as Partial<LedgerPostingConfig>; // a reversal has none of these slots
  const out: { suffix: string; expr: unknown }[] = [];
  (Array.isArray(cfg.lines) ? cfg.lines : []).forEach((l, i) => {
    if (!isObject(l)) return;
    if (isExprValue(l.account)) out.push({ suffix: `ledger.lines.${i}.account`, expr: l.account.expr });
    if (isExprValue(l.amount)) out.push({ suffix: `ledger.lines.${i}.amount`, expr: l.amount.expr });
  });
  if (isExprValue(cfg.effectiveAt)) out.push({ suffix: 'ledger.effectiveAt', expr: cfg.effectiveAt.expr });
  return out;
}

/**
 * Shape of a `ledger_post` effect: no other effect fields, a valid `ledger` config, a usable idempotency key part, account keys
 * that cannot reach a system account under `ensureAccounts`. Its order (after every other effect: `ledger_post_order`) is
 * checked by the effects walk, which also follows fired transitions.
 */
export function ledgerPostShapeProblems(e: CommitEffect, path: string): Problem[] {
  const out: Problem[] = [];
  const has = (v: unknown): boolean => v !== undefined && v !== null;
  if (e.table !== '') out.push(err('effect_shape', `Effect '${e.key}' (ledger_post) takes no table; leave it empty`, `${path}.table`));
  if (has(e.target)) out.push(err('effect_shape', `Effect '${e.key}' (ledger_post) takes no target`, `${path}.target`));
  if (has(e.values)) out.push(err('effect_shape', `Effect '${e.key}' (ledger_post) takes no values`, `${path}.values`));
  if (has(e.transitionKey)) out.push(err('effect_shape', `Effect '${e.key}' (ledger_post) takes no transitionKey`, `${path}.transitionKey`));
  const parsed = LedgerPostConfigSchema.safeParse(e.ledger);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    out.push(err('effect_shape', `Effect '${e.key}' (ledger_post) needs a valid ledger: ${i ? `${i.path.join('.') || 'ledger'}: ${i.message}` : 'invalid'}`, `${path}.ledger`));
    return out;
  }
  const cfg = parsed.data;
  if (cfg.key !== undefined) {
    if (RESERVED_KEY_RE.test(cfg.key)) out.push(err('ledger_key_reserved', `Effect '${e.key}': the open:, openrev: and manual: key prefixes are reserved`, `${path}.ledger.key`));
    else if (BARE_KEY_RE.test(cfg.key)) out.push(err('ledger_key_not_unique', `Effect '${e.key}': the idempotency key part may not be only {{now}} or only {{input...}}; add text or a value from the row`, `${path}.ledger.key`));
  }
  if (cfg.kind === 'reversal') return out; // no lines: the ledger negates the original
  cfg.lines.forEach((l, i) => {
    const at = `${path}.ledger.lines.${i}`;
    if (isLiteral(l.amount)) {
      try {
        if (parseMinorUnits(l.amount) === 0n) out.push(err('ledger_amount', `Effect '${e.key}': a line may not be zero`, `${at}.amount`));
      } catch {
        out.push(err('ledger_amount', `Effect '${e.key}': amounts are integer minor units as strings (for example "12345")`, `${at}.amount`));
      }
    }
    if (typeof l.account === 'string') {
      if (l.account.startsWith('@') && !isLiteral(l.account)) {
        out.push(err('ledger_account_system', `Effect '${e.key}': an account that starts with @ must be fully literal; a template may not build a system account key`, `${at}.account`));
      } else if (isLiteral(l.account) && (l.account.length < 1 || l.account.length > ACCOUNT_KEY_MAX)) {
        out.push(err('ledger_account_invalid', `Effect '${e.key}': account keys are 1 to ${ACCOUNT_KEY_MAX} characters`, `${at}.account`));
      }
    }
    if (cfg.ensureAccounts === true) {
      const a = l.account;
      if (typeof a !== 'string' || a.startsWith('@') || a.startsWith('{{') || a.startsWith('$.') || a === '') {
        out.push(err('ledger_account_system', `Effect '${e.key}': with ensureAccounts an account must be a fixed text that does not start with @ (for example driver:{{row.id}}), never an {expr} or a bare template`, `${at}.account`));
      }
    }
  });
  return out;
}

/**
 * What the workspace's ledger says about the literal parts: bucket keys exist and are live, literal accounts exist (unless
 * `ensureAccounts`; a templated account is checked when the move runs), and where every amount of a currency is literal they
 * sum to zero. A currency set on a line must equal its bucket's.
 */
/** The literal account keys of a ledger_post (what the validate service looks up). */
export function literalAccountKeys(effects: readonly CommitEffect[]): string[] {
  const out = new Set<string>();
  for (const e of effects) {
    const cfg = isLedgerPost(e) ? LedgerPostConfigSchema.safeParse(e.ledger) : null;
    if (cfg?.success && cfg.data.kind !== 'reversal') for (const l of cfg.data.lines) if (isLiteral(l.account)) out.add(l.account);
  }
  return [...out];
}

export function ledgerPostRefProblems(e: CommitEffect, ledger: LedgerEnv, path: string): Problem[] {
  const parsed = LedgerPostConfigSchema.safeParse(e.ledger);
  if (!parsed.success) return []; // reported by the shape check
  const cfg = parsed.data;
  if (cfg.kind === 'reversal') return []; // what it undoes is known only when the move runs
  const out: Problem[] = [];
  const sums = new Map<string, { sum: bigint; open: boolean }>();
  cfg.lines.forEach((l, i) => {
    const at = `${path}.ledger.lines.${i}`;
    const bucket = ledger.buckets.get(l.bucket);
    if (!bucket) out.push(err('ledger_bucket_unknown', `Effect '${e.key}': ledger bucket '${l.bucket}' does not exist`, `${at}.bucket`));
    else if (bucket.archived) out.push(err('ledger_bucket_archived', `Effect '${e.key}': ledger bucket '${l.bucket}' is archived`, `${at}.bucket`));
    else if (l.currency !== undefined && l.currency !== bucket.currency) out.push(err('ledger_currency_mismatch', `Effect '${e.key}': bucket '${l.bucket}' is ${bucket.currency}, not ${l.currency}`, `${at}.currency`));
    if (isLiteral(l.account) && cfg.ensureAccounts !== true && !ledger.accounts.has(l.account)) {
      out.push(err('ledger_account_unknown', `Effect '${e.key}': ledger account '${l.account}' does not exist (set ensureAccounts to create it)`, `${at}.account`));
    }
    const currency = l.currency ?? bucket?.currency ?? 'INR';
    const s = sums.get(currency) ?? { sum: 0n, open: false };
    if (isLiteral(l.amount)) {
      try {
        s.sum += parseMinorUnits(l.amount);
      } catch {
        // reported by the shape check
      }
    } else {
      s.open = true;
    }
    sums.set(currency, s);
  });
  for (const [currency, s] of sums) {
    if (!s.open && s.sum !== 0n) out.push(err('ledger_unbalanced', `Effect '${e.key}': the ${currency} lines sum to ${s.sum} instead of zero`, `${path}.ledger.lines`));
  }
  if (cfg.kind === 'down_payment') {
    // the poster's rule (normalizePost), for what is literal: only the down_payment bucket; ordinary accounts are credited
    cfg.lines.forEach((l, i) => {
      const at = `${path}.ledger.lines.${i}`;
      if (l.bucket !== DOWN_PAYMENT_BUCKET) out.push(err('ledger_down_payment_shape', `Effect '${e.key}': a down payment touches only the ${DOWN_PAYMENT_BUCKET} bucket`, `${at}.bucket`));
      // a templated account renders to an ordinary account (a rendered @ is refused at run time), so only a literal @ account may be debited
      else if (isLiteral(l.amount) && l.amount.startsWith('-') && !(isLiteral(l.account) && l.account.startsWith('@'))) {
        out.push(err('ledger_down_payment_shape', `Effect '${e.key}': a down payment credits ordinary accounts with a positive amount`, `${at}.amount`));
      }
    });
    // every down payment needs a system clearing line to balance its customer credit, and ensureAccounts never reaches a system account:
    // the run would refuse it with ledger_account_system (LedgerWorkflowPost.check), so say so at publish
    // (the generic ensureAccounts rule above already reports it when any line is @, templated at the start or empty: do not say it twice)
    const generic = cfg.lines.some((l) => typeof l.account !== 'string' || l.account.startsWith('@') || l.account.startsWith('{{') || l.account.startsWith('$.') || l.account === '');
    if (cfg.ensureAccounts === true && !generic) {
      out.push(err('ledger_account_system', `Effect '${e.key}': a down payment cannot use ensureAccounts (its clearing line is a system account, which ensureAccounts never creates); create the customer accounts another way`, `${path}.ledger.ensureAccounts`));
    }
    // all lines literal system accounts: no customer is credited, and the poster refuses it (normalizePost: ledger_down_payment_shape).
    // A templated account can never render a system account, so it counts as ordinary.
    if (cfg.lines.every((l) => isLiteral(l.account) && l.account.startsWith('@'))) {
      out.push(err('ledger_down_payment_shape', `Effect '${e.key}': a down payment needs at least one ordinary (non-@) account to credit`, `${path}.ledger.lines`));
    }
  }
  return out;
}

export interface LedgerPostFacts {
  effectKey: string;
  /** Literal account keys (a templated account is not known before the move runs). */
  accounts: string[];
  buckets: string[];
  ensureAccounts: boolean;
  /** The entry kind the effect posts (`posting` when not authored). */
  kind: 'posting' | 'transfer' | 'down_payment' | 'reversal';
}

/** What publishing (or saving a live binding with) these effects commits the workflow to post: for the permission check and its audit row. */
export function ledgerPostFacts(effects: readonly CommitEffect[] | undefined): LedgerPostFacts[] {
  const out: LedgerPostFacts[] = [];
  for (const e of effects ?? []) {
    if (!isLedgerPost(e)) continue;
    const cfg = LedgerPostConfigSchema.safeParse(e.ledger);
    const post = cfg.success && cfg.data.kind !== 'reversal' ? cfg.data : null;
    const lines = post?.lines ?? [];
    out.push({
      effectKey: e.key,
      accounts: [...new Set(lines.flatMap((l) => (isLiteral(l.account) ? [l.account] : [])))].sort(),
      buckets: [...new Set(lines.map((l) => l.bucket))].sort(),
      ensureAccounts: post?.ensureAccounts === true,
      kind: (cfg.success && cfg.data.kind) || 'posting',
    });
  }
  return out;
}
