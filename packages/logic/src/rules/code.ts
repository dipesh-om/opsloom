// Code rules (spec §5.5): `(input, params, h) => output`, run by the @wb/functions sandbox. Track R wraps the source, so
// the sandbox does not change. A code rule is pure and a leaf: `h` is the Functions helper library with the clock at
// `as_of` 00:00 UTC, there is no way to call a rule from inside, and expressions cannot call a code rule (Task 10).
// Inside, numbers are JS numbers; the output comes back as JSON, is converted as in §4.2 and checked against the type.
import type { SandboxRequest, SandboxResult } from '@wb/functions';
import type { RuleEvalErrorCode, RuleTrace } from '@wb/types';
import { parseDate } from '../eval/dates.ts';
import { openSession } from '../eval/evaluate.ts';
import { POISON, toPlain } from '../eval/values.ts';
import { bindInputs, CoerceError, coerceValue, typeIssue, type EvaluateRuleOptions, type RuleVersionLike } from './evaluate-rule.ts';

/** The server passes `FunctionPool.run`; the browser passes `createBrowserFunctionHost().run`. */
export type CodeRunner = (req: SandboxRequest) => Promise<SandboxResult>;

export interface CodeRuleOptions extends Omit<EvaluateRuleOptions, 'rules' | 'callDepth' | 'callStack' | 'shared' | 'asOf'> {
  /** A code rule always has an evaluation date: its sandbox clock is set to it. */
  asOf: string;
  runner?: CodeRunner;
}

// ---- is it a function expression? ----------------------------------------------------------------------------------

type Tok = { t: 'id' | 'num' | 'str' | 're' | 'op' | 'open' | 'close' | 'comma' | 'semi' | 'arrow'; v: string; depth: number; match: number };

const ID_START = /[\p{ID_Start}$_\\]/u;
const ID_PART = /[\p{ID_Continue}$‌‍\\]/u;
// After these an `/` starts a regular expression; after any other word (or a value) it divides.
const KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield']);
// Keywords in one place and identifiers in another (`for (x of /re/)` but `of / 2`; `await` outside async code).
const AMBIGUOUS_WORDS = new Set(['of', 'await', 'let', 'async', 'get', 'set', 'static']);
// `if (…) /re/`: after the head of one of these a statement starts.
const CONTROL_HEADS = new Set(['if', 'while', 'for', 'with']);
// `else {} /re/`: after one of these a `{` opens a block.
const BLOCK_WORDS = new Set(['else', 'do', 'try', 'finally']);

/** Tokens of `src`, or null when it is malformed (an unclosed string, comment, template or bracket, or mismatched brackets). */
function tokenize(src: string): Tok[] | null {
  const toks: Tok[] = [];
  const brackets: number[] = []; // indexes of open tokens ('${' is an open token too)
  const modes: ('code' | 'tpl')[] = ['code'];
  const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const CLOSE = new Set([')', ']', '}']);
  let i = 0;
  const n = src.length;
  const push = (t: Tok['t'], v: string) => {
    toks.push({ t, v, depth: brackets.length, match: -1 });
  };
  // Does an `/` here start a regular expression (true), divide (false), or can it not be told without a parser (null,
  // and the source is refused)? A wrong guess would hide brackets from one reader and not the other.
  const regexAllowed = (): boolean | null => {
    const p = toks[toks.length - 1];
    if (!p) return true;
    if (p.t === 'num' || p.t === 'str' || p.t === 're') return false;
    if (p.t === 'id') return AMBIGUOUS_WORDS.has(p.v) ? null : KEYWORDS.has(p.v);
    if (p.t === 'op' && (p.v === '++' || p.v === '--')) {
      // Postfix after a value (`a++ / b` divides); prefix anywhere else, and then the TypeScript parser reads `++/re/` as a regex.
      const q = toks[toks.length - 2];
      if (!q) return true;
      // A line break before `++` after a value inserts a semicolon, making it a prefix; without positions, refuse.
      if (/\n\s*$/.test(src.slice(0, src.lastIndexOf(p.v, i - 1)))) return q.t === 'open' || q.t === 'comma' || q.t === 'semi' || q.t === 'arrow' || q.t === 'op' ? true : null;
      if (q.t === 'num' || q.t === 'str' || q.t === 're') return false;
      if (q.t === 'id') return AMBIGUOUS_WORDS.has(q.v) ? null : KEYWORDS.has(q.v);
      if (q.t === 'close') {
        if (q.v === '}') return null;
        if (q.v === ']') return false;
        const h = toks[q.match - 1];
        return h?.t === 'id' && CONTROL_HEADS.has(h.v) ? true : false; // `if (x) ++/re/` is a prefix
      }
      return true;
    }
    if (p.t !== 'close') return true;
    if (p.v === ']') return false;
    const before = toks[p.match - 1];
    // `if (…) /re/`: a regex; any other `)` ends an expression.
    if (p.v === ')') return before?.t === 'id' && CONTROL_HEADS.has(before.v);
    // `}`: a block (a regex follows) or an object literal (a division follows); anything else is refused.
    if (!before) return null;
    if (before.t === 'arrow' || before.t === 'semi' || (before.t === 'open' && before.v === '{') || (before.t === 'close' && before.v === '}')) return true;
    if (before.t === 'id') return BLOCK_WORDS.has(before.v) ? true : KEYWORDS.has(before.v) ? false : null;
    if (before.t === 'close' && before.v === ')') {
      const head = toks[before.match - 1];
      return head?.t === 'id' && (CONTROL_HEADS.has(head.v) || head.v === 'catch' || head.v === 'switch') ? true : null;
    }
    if (before.t === 'op' && before.v === ':') return null; // a label or `case` (block) or a property value (object)
    return false; // after `(`, `[`, `,`, `${`, an operator: an object literal
  };
  while (i < n) {
    const mode = modes[modes.length - 1];
    const c = src[i];
    if (mode === 'tpl') {
      if (c === '\\') i += 2;
      else if (c === '`') {
        push('str', '`');
        modes.pop();
        i++;
      } else if (c === '$' && src[i + 1] === '{') {
        push('str', '`');
        brackets.push(toks.length);
        push('open', '${');
        modes.push('code');
        i += 2;
      } else i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n' && src[i] !== '\r' && src[i] !== ' ' && src[i] !== ' ') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2);
      if (e < 0) return null;
      i = e + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      for (;;) {
        if (j >= n || src[j] === '\n') return null;
        if (src[j] === '\\') j += 2;
        else if (src[j] === c) break;
        else j++;
      }
      push('str', c);
      i = j + 1;
    } else if (c === '`') {
      modes.push('tpl');
      i++;
    } else if ((c === '<' && src.startsWith('<!--', i)) || (c === '-' && src.startsWith('-->', i))) {
      return null; // HTML-like comments (Annex B): QuickJS reads them as comments, so they could hide brackets
    } else if (c === '/' && regexAllowed() !== false) {
      if (regexAllowed() === null) return null;
      let j = i + 1;
      let cls = false;
      for (;;) {
        if (j >= n || src[j] === '\n') return null;
        const d = src[j];
        if (d === '\\') j += 2;
        else if (d === '[') (cls = true), j++;
        else if (d === ']') (cls = false), j++;
        else if (d === '/' && !cls) break;
        else j++;
      }
      j++;
      while (j < n && ID_PART.test(src[j])) j++;
      push('re', '/');
      i = j;
    } else if (c in OPEN) {
      brackets.push(toks.length);
      push('open', c);
      i++;
    } else if (CLOSE.has(c)) {
      const o = brackets.pop();
      if (o === undefined) return null;
      const want = toks[o].v === '${' ? '}' : OPEN[toks[o].v];
      if (c !== want) return null;
      push('close', c);
      toks[toks.length - 1].depth = brackets.length;
      toks[toks.length - 1].match = o;
      toks[o].match = toks.length - 1;
      if (toks[o].v === '${') modes.pop();
      i++;
    } else if (c === ',') {
      push('comma', c);
      i++;
    } else if (c === ';') {
      push('semi', c);
      i++;
    } else if (c === '=' && src[i + 1] === '>') {
      push('arrow', '=>');
      i += 2;
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      let j = i + 1;
      while (j < n && /[0-9a-zA-Z_.]/.test(src[j])) j++;
      push('num', src.slice(i, j));
      i = j;
    } else if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_PART.test(src[j])) j++;
      push('id', src.slice(i, j));
      i = j;
    } else if ((c === '+' || c === '-') && src[i + 1] === c) {
      push('op', c + c);
      i += 2;
    } else {
      push('op', c);
      i++;
    }
  }
  if (brackets.length > 0 || modes.length !== 1) return null;
  return toks;
}

/**
 * Is `source` one function expression (`(a, b) => …`, `x => …`, `function (…) {…}`, or either in parentheses)? A tokenizer
 * checks that brackets, strings, templates and comments are balanced, that nothing follows the function at the top level
 * (no comma or semicolon that could end the wrapper's expression early) and that the shape is a function. Where the
 * tokenizer cannot tell a regex from a division the way a parser would (`of /`, a `}` after a function), and for
 * HTML-like comments, the source is refused rather than guessed. Nothing is executed or constructed; the sandbox's own
 * parser has the last word at run time, and the sandbox is the security boundary either way.
 */
export function isFunctionExpression(source: string): boolean {
  if (typeof source !== 'string') return false;
  const toks = tokenize(source);
  if (!toks || toks.length === 0) return false;
  if (toks.some((t) => t.depth === 0 && (t.t === 'comma' || t.t === 'semi'))) return false;
  const arrowBody = (lo: number, hi: number): boolean => {
    if (lo >= hi) return false;
    if (toks[lo].t === 'open' && toks[lo].v === '{') return toks[lo].match === hi - 1;
    return true; // an expression; the sandbox parses it
  };
  const fn = (lo: number, hi: number): boolean => {
    if (lo >= hi) return false;
    const a = toks[lo];
    if (a.t === 'id' && a.v === 'function') {
      let k = lo + 1;
      if (toks[k]?.t === 'id') k++;
      if (toks[k]?.t !== 'open' || toks[k].v !== '(') return false;
      const body = toks[k].match + 1;
      return toks[body]?.t === 'open' && toks[body].v === '{' && toks[body].match === hi - 1;
    }
    if (a.t === 'id' && toks[lo + 1]?.t === 'arrow') return arrowBody(lo + 2, hi);
    if (a.t === 'open' && a.v === '(') {
      const m = a.match;
      if (toks[m + 1]?.t === 'arrow') return arrowBody(m + 2, hi);
      return m === hi - 1 && fn(lo + 1, hi - 1);
    }
    return false;
  };
  return fn(0, toks.length);
}

/** The code the sandbox runs: the author's function called with `(input, params, h)`. */
export function wrapCodeRule(source: string): string {
  return `(__wb, h) => (${source}\n)(__wb.input, __wb.params, h)`;
}

// ---- running -------------------------------------------------------------------------------------------------------

/** A sandbox failure as a rule error: a timeout, an output over the limit, or the code's own error. */
function sandboxError(e: { code: string; message: string }): { code: RuleEvalErrorCode; message: string; limit?: 'outputBytes' } {
  if (e.code === 'function_timeout') return { code: 'code_timeout', message: e.message };
  if (/^Output is larger than/.test(e.message)) return { code: 'limit', message: `The result is larger than 1,048,576 bytes (outputBytes). ${e.message}.`, limit: 'outputBytes' };
  return { code: 'code_error', message: e.message };
}

export async function runCodeRule(rule: RuleVersionLike, input: Record<string, unknown>, opts: CodeRuleOptions): Promise<RuleTrace> {
  const def = rule.definition;
  const params: Record<string, unknown> = Object.create(null);
  for (const [name, decl] of Object.entries(def.params ?? {})) params[name] = decl?.value;
  const s = openSession({ mode: 'strict', params, asOf: opts.asOf, limits: opts.limits, trace: opts.trace });
  const trace: RuleTrace = {
    rule: { key: rule.key, versionNo: rule.versionNo, kind: def.kind },
    asOf: opts.asOf,
    input: opts.trace ? (toPlain(input) as Record<string, unknown>) : input,
    value: null,
    errors: s.errors,
    nodes: [],
    calls: [],
  };
  const fail = (code: RuleEvalErrorCode, message: string, path = '', limit?: Parameters<typeof s.ctx.fail>[3]) => {
    s.ctx.fail(code, message, path, limit);
    return trace;
  };
  try {
    parseDate(opts.asOf);
  } catch {
    return fail('invalid_argument', `"${String(opts.asOf)}" is not a date (YYYY-MM-DD).`);
  }
  if (def.kind !== 'code') return fail('invalid_argument', 'runCodeRule runs code rules only.');
  if (!isFunctionExpression(def.body.source)) return fail('code_error', 'The source is not a function expression, such as (input, params, h) => output.', '/body/source');
  if (!opts.runner) return fail('code_error', 'No code runner is available to run this code rule.');
  const data = bindInputs(s, def, input);
  if (data === null) return trace;
  const plainParams = toPlain(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, v === undefined ? null : v])));
  let res: SandboxResult;
  try {
    res = await opts.runner({
      code: wrapCodeRule(def.body.source),
      input: { input: { ...(toPlain(data) as Record<string, unknown>), as_of: opts.asOf }, params: plainParams },
      now: `${opts.asOf}T00:00:00.000Z`,
    });
  } catch (e) {
    return fail('code_error', e instanceof Error ? e.message : 'The code runner failed.');
  }
  if (!res.ok) {
    const e = sandboxError(res.error);
    return fail(e.code, e.message, '', e.limit);
  }
  let raw: unknown;
  try {
    raw = coerceValue(res.output, def.output.type, s.limits);
  } catch (e) {
    if (!(e instanceof CoerceError)) throw e;
    return fail(e.code === 'type_mismatch' ? 'output_type' : e.code, e.message, '', e.limit);
  }
  const issue = typeIssue(raw, def.output.type);
  if (issue) return fail('output_type', issue);
  const value = s.finish(raw === undefined ? POISON : raw);
  trace.value = s.errors.length > 0 ? null : value;
  return trace;
}
