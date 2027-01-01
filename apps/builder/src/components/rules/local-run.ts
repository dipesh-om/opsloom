// Browser-side evaluation for the Try and Tests panels (pure apart from the lazily created code host, so it tests under
// `node --test`). Non-code rules run through `runRule` from @wb/logic; code rules go to a `CodeRunner`, by default the
// browser function host from `@wb/functions/browser` (never the `@wb/functions` index, which pulls in node-only code).
import { Dec, runRule, type RuleSource, type RuleVersionLike } from "@wb/logic";
import type { RuleDefinition, RuleEvalError, RuleTest, RuleTestsRunDTO, RuleTrace, RuleTryDTO, RuleType } from "@wb/types";
import { parseDefault } from "./draft-state.ts";
import { isRecord } from "@wb/types";

/** What a rule's callees are, as `GET /v1/tables/:id/rules` lists them. */
export type Callee = { key: string; versionNo: number; effectiveFrom: string; definition: RuleDefinition };

/** A synchronous source over published versions: the pinned one, else the newest in force on `asOf`. */
export function ruleSourceOf(callees: Callee[]): RuleSource {
  const list = Array.isArray(callees) ? callees.filter((c) => c && typeof c.key === "string") : [];
  return {
    resolve(key, opts) {
      const mine = list.filter((c) => c.key === key);
      const hit = opts.version !== undefined ? mine.find((c) => c.versionNo === opts.version) : [...mine].filter((c) => c.effectiveFrom <= opts.asOf).sort((a, b) => b.versionNo - a.versionNo)[0];
      return hit ? { key: hit.key, versionNo: hit.versionNo, definition: hit.definition } : null;
    },
    exists: (key) => list.some((c) => c.key === key),
  };
}

type Runner = NonNullable<Parameters<typeof runRule>[2]["runner"]>;
let browserRunner: Promise<Runner> | null = null;

/** The browser function host, created on first use (a Web Worker: never at import or on the server). */
function defaultRunner(): Promise<Runner> {
  browserRunner ??= import("@wb/functions/browser")
    .then((m) => m.createBrowserFunctionHost().run as Runner)
    .catch((e: unknown) => {
      browserRunner = null; // a failed import must be retried next time, not cached
      throw e;
    });
  return browserRunner;
}

export type LocalOptions = {
  key?: string | null;
  callees?: Callee[];
  /** The date for tests without their own `asOf` (the workspace's today); UTC today when missing. */
  defaultAsOf?: string;
  /** `undefined`: the browser host; `null`: none (a code rule then reports `code_error`). */
  runner?: Runner | null;
};

const failure = (message: string, def: unknown, input: Record<string, unknown>, asOf: string, code: RuleEvalError["code"] = "invalid_argument"): RuleTryDTO => {
  const kind = (def as { kind?: RuleTrace["rule"]["kind"] } | null)?.kind ?? "expression";
  const errors: RuleEvalError[] = [{ code, message }];
  return { value: null, errors, trace: { rule: { key: null, versionNo: null, kind }, asOf, input, value: null, errors, nodes: [], calls: [] } };
};

/** Runs a draft definition in the browser. Never throws: a malformed definition comes back as an error result. */
export async function runLocal(def: RuleDefinition, input: Record<string, unknown>, asOf: string | undefined, opts: LocalOptions = {}): Promise<RuleTryDTO> {
  const when = asOf ?? "";
  if (typeof def !== "object" || def === null || typeof (def as { kind?: unknown }).kind !== "string") return failure("The definition is not a rule.", def, input, when);
  try {
    const rule: RuleVersionLike = { key: opts.key ?? null, versionNo: null, definition: def };
    let runner: Runner | undefined;
    if (def.kind === "code" && opts.runner !== null) runner = opts.runner ?? (await defaultRunner());
    const trace = await runRule(rule, input, { asOf, trace: true, rules: ruleSourceOf(opts.callees ?? []), runner });
    return { value: trace.value, errors: trace.errors, trace };
  } catch (e) {
    return failure(e instanceof Error ? e.message : "The rule could not be run.", def, input, when, def.kind === "code" ? "code_error" : "invalid_argument");
  }
}


/** A copy of the server's `valuesEqual` (tests-runner.ts): decimals for numbers, null equals missing, key order ignored. */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (typeof a === "number" && typeof b === "number") {
    try {
      return Dec.from(a).eq(Dec.from(b));
    } catch {
      return a === b;
    }
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => valuesEqual(x, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && valuesEqual(a[k], b[k]));
  }
  return a === b;
}

/** `$error` is an expectation only when `expect` is exactly `{$error: string}` (the server's `errorExpected`). */
const errorExpected = (expect: unknown): string | null => {
  if (!isRecord(expect)) return null;
  const keys = Object.keys(expect);
  return keys.length === 1 && keys[0] === "$error" && typeof expect.$error === "string" ? expect.$error : null;
};

/** Do the local and the server result agree on the value and the error codes? */
export function sameResult(a: Pick<RuleTryDTO, "value" | "errors">, b: Pick<RuleTryDTO, "value" | "errors">): boolean {
  const codes = (r: Pick<RuleTryDTO, "errors">) => (r.errors ?? []).map((e) => e.code).join(",");
  return valuesEqual(a.value, b.value) && codes(a) === codes(b);
}

/**
 * Today as a calendar date. The server uses the workspace's `settings.timezone`; the builder does not have it here, so
 * this falls back to UTC (the server's own fallback when no zone is set). Same helper for tests and the Try default.
 */
export function today(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

/** Duplicated from the server's `MAX_RULE_TESTS_RUN` (apps/server/src/modules/rules/tests-runner.ts): keep in step. */
export const MAX_RULE_TESTS_RUN = 200;

const isTest = (t: unknown): t is RuleTest => typeof t === "object" && t !== null && typeof (t as RuleTest).name === "string" && typeof (t as RuleTest).input === "object" && (t as RuleTest).input !== null;

/** A test passes when the value equals `expect`, or the first error is the `{$error}` it expects. */
function passes(expect: unknown, r: Pick<RuleTryDTO, "value" | "errors">): boolean {
  const wanted = errorExpected(expect);
  if (wanted !== null) return r.errors.some((e) => e.code === wanted);
  return r.errors.length === 0 && valuesEqual(r.value, expect);
}

/** The rule's own tests, run in the browser, in the shape of the server's `tests/run`. */
export async function runTestsLocal(def: RuleDefinition, opts: LocalOptions = {}): Promise<RuleTestsRunDTO> {
  const tests: unknown[] = Array.isArray(def?.tests) ? def.tests : [];
  const results: RuleTestsRunDTO["results"] = [];
  const defaultAsOf = opts.defaultAsOf ?? today();
  for (const [i, t] of tests.entries()) {
    if (i >= MAX_RULE_TESTS_RUN) {
      const name = typeof (t as RuleTest | null)?.name === "string" ? (t as RuleTest).name : `test ${i + 1}`;
      results.push({ name, ok: false, value: null, errors: [{ code: "limit", message: `Only the first ${MAX_RULE_TESTS_RUN} tests are run; this one was not.` }] });
      continue;
    }
    if (!isTest(t)) {
      results.push({ name: `test ${i + 1}`, ok: false, value: null, errors: [{ code: "invalid_argument", message: "Malformed test." }] });
      continue;
    }
    const r = await runLocal(def, t.input, t.asOf ?? defaultAsOf, opts);
    results.push({ name: t.name, ok: passes(t.expect, r), value: r.value, errors: r.errors });
  }
  const passed = results.filter((r) => r.ok).length;
  return { passed, failed: results.length - passed, results };
}

// ---- Try inputs ------------------------------------------------------------------------------------------------------

export type InputField = { name: string; type: RuleType; required: boolean; default?: unknown };

/** One typed field per declared input. */
export function inputFieldsOf(def: RuleDefinition): InputField[] {
  const inputs = (def as { inputs?: unknown } | null)?.inputs;
  if (typeof inputs !== "object" || inputs === null) return [];
  return Object.entries(inputs as Record<string, { type?: RuleType; required?: boolean; default?: unknown }>).map(([name, d]) => ({
    name,
    type: d?.type ?? "text",
    required: d?.required === true,
    default: d?.default,
  }));
}

export type ParsedInputs = { ok: true; input: Record<string, unknown> } | { ok: false; errors: Record<string, string> };

/** Field texts to an input object by each field's type. Empty text is left out (the rule reports a missing input). */
export function parseInputs(def: RuleDefinition, texts: Record<string, string>): ParsedInputs {
  const input: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const f of inputFieldsOf(def)) {
    const text = texts[f.name] ?? "";
    // A text input keeps its text as typed, even if it is blank, once something was entered.
    const p = f.type === "text" && text !== "" ? ({ ok: true, value: text } as const) : parseDefault(f.type, text);
    if (!p.ok) errors[f.name] = p.error;
    else if (p.value !== undefined) input[f.name] = p.value;
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, input };
}

/** `Try N`, the first N past the list's size whose name no existing test has. */
export function nextTryName(tests: RuleTest[]): string {
  const have = new Set((Array.isArray(tests) ? tests : []).map((t) => t?.name));
  let n = (Array.isArray(tests) ? tests : []).length + 1;
  while (have.has(`Try ${n}`)) n++;
  return `Try ${n}`;
}

/** The `tests` list with the current Try appended: its value, or the first error as `{$error}`. */
export function appendTest(tests: RuleTest[], name: string, input: Record<string, unknown>, asOf: string, value: unknown, errors: Pick<RuleEvalError, "code" | "message">[] = []): RuleTest[] {
  const expect = errors[0] ? { $error: errors[0].code } : value;
  return [...(Array.isArray(tests) ? tests : []), { name, input, asOf, expect }];
}
