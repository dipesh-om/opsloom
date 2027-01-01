// One parity case (spec §12.4) -> {value, errors}. Pure: no Node APIs, so the same module runs in Node and in a browser
// bundle (Chromium). A code rule needs a `runner`: `inProcessHost().run` on the server, `createBrowserFunctionHost().run`
// in the browser. The case file is `@wb/logic/parity/cases.json`.
import { evaluate, type EvalMode } from '../eval/evaluate.ts';
import type { RuleSource, RuleVersionLike } from '../rules/evaluate-rule.ts';
import type { CodeRunner } from '../rules/code.ts';
import { runRule } from '../rules/run-rule.ts';

export interface ParityCase {
  name: string;
  kind: 'expr' | 'rule';
  /** Expression cases: the mode (default `strict`). Rule cases always run in the rule's own (strict) mode. */
  mode?: EvalMode;
  expr?: unknown;
  data?: unknown;
  rule?: RuleVersionLike;
  /** Rules the case may call with the `rule` operator (every version in force on any date). */
  rules?: RuleVersionLike[];
  input?: Record<string, unknown>;
  asOf?: string;
  params?: Record<string, unknown>;
  /** `value` (JSON; absent means empty) and the error codes in order (absent means none). */
  expect: { value?: unknown; errors?: string[] };
}

export interface ParityResult {
  value: unknown;
  errors: string[];
}

export const PARITY_AS_OF = '2026-10-02';

/** JSON shape with sorted keys; `-0` is 0 and `undefined` or a non-finite number is null (what a JSON file can say). */
export function canonical(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? (v === 0 ? 0 : v) : null;
  if (Array.isArray(v)) return v.map(canonical);
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) Object.defineProperty(out, k, { value: canonical(o[k]), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return v;
}

/** What a case file says about the answer, in the shape `runParityCase` returns. */
export function expected(c: ParityCase): ParityResult {
  return { value: canonical(c.expect.value), errors: c.expect.errors ?? [] };
}

function sourceOf(rules: RuleVersionLike[]): RuleSource {
  return {
    resolve: (key, o) => {
      const mine = rules.filter((r) => r.key === key);
      if (o.version !== undefined) return mine.find((r) => r.versionNo === o.version) ?? null;
      return mine[mine.length - 1] ?? null;
    },
    exists: (key) => rules.some((r) => r.key === key),
  };
}

export async function runParityCase(c: ParityCase, opts: { runner?: CodeRunner } = {}): Promise<ParityResult> {
  const asOf = c.asOf ?? PARITY_AS_OF;
  const rules = c.rules ? sourceOf(c.rules) : undefined;
  if (c.kind === 'expr') {
    const r = evaluate(c.expr, c.data ?? {}, { mode: c.mode ?? 'strict', asOf, ...(c.params ? { params: c.params } : {}), ...(rules ? { rules } : {}) });
    return { value: canonical(r.value), errors: r.errors.map((e) => e.code) };
  }
  if (!c.rule) throw new Error(`parity case ${c.name}: a rule case needs a rule`);
  const t = await runRule(c.rule, c.input ?? {}, { asOf, ...(rules ? { rules } : {}), ...(opts.runner ? { runner: opts.runner } : {}) });
  return { value: canonical(t.value), errors: t.errors.map((e) => e.code) };
}
