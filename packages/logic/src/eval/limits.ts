// Static size and shape of an expression, and the helpers the evaluator uses to enforce LOGIC_LIMITS (spec §11).
import { LOGIC_LIMITS, type LogicLimit, type Problem } from '@wb/types';

export type Limits = { readonly [K in LogicLimit]: number };

const fmt = (n: number) => n.toLocaleString('en-US');

/** An expression is one JSON value; an operator call is an object with exactly one key. */
const isCall = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1;

/**
 * The static size of an expression: every scalar, operator call, list and record is a node, except the argument list
 * of an operator (`{"+": [a, b]}`: the call is one node, `a` and `b` are its children). Depth is the longest chain of
 * nodes. Iterative (an explicit stack), so a 100,000-deep input cannot overflow the JS stack.
 */
export function measure(expr: unknown): { nodes: number; depth: number } {
  const memoKey = expr !== null && typeof expr === 'object' ? expr : undefined;
  const known = memoKey && MEASURED.get(memoKey);
  if (known) return known;
  const result = measureWalk(expr);
  if (memoKey) MEASURED.set(memoKey, result);
  return result;
}
/** A rule body is measured once however many times it is called (a call in a loop must not pay a 5,000-node walk each). */
const MEASURED = new WeakMap<object, { nodes: number; depth: number }>();

function measureWalk(expr: unknown): { nodes: number; depth: number } {
  let nodes = 0;
  let depth = 0;
  // [value, depth of the parent, is the argument list of a call]
  const stack: [unknown, number, boolean][] = [[expr, 0, false]];
  while (stack.length > 0) {
    const [v, parent, isArgs] = stack.pop()!;
    if (Array.isArray(v)) {
      let d = parent;
      if (!isArgs) {
        nodes++;
        d = parent + 1;
        if (d > depth) depth = d;
      }
      for (let i = v.length - 1; i >= 0; i--) stack.push([v[i], d, false]);
    } else if (v !== null && typeof v === 'object') {
      nodes++;
      const d = parent + 1;
      if (d > depth) depth = d;
      const keys = Object.keys(v);
      const call = keys.length === 1;
      for (const k of keys) {
        const child = (v as Record<string, unknown>)[k];
        stack.push([child, d, call && Array.isArray(child)]);
      }
    } else {
      nodes++;
      if (parent + 1 > depth) depth = parent + 1;
    }
  }
  return { nodes, depth };
}

/** The first static limit an expression breaks (depth first), or undefined. */
export function sizeProblem(expr: unknown, limits: Limits = LOGIC_LIMITS): { limit: 'depth' | 'nodes'; message: string } | undefined {
  const m = measure(expr);
  if (m.depth > limits.depth) return { limit: 'depth', message: `The expression is nested ${fmt(m.depth)} levels deep; the limit is ${fmt(limits.depth)} (depth).` };
  if (m.nodes > limits.nodes) return { limit: 'nodes', message: `The expression has ${fmt(m.nodes)} nodes; the limit is ${fmt(limits.nodes)} (nodes).` };
  return undefined;
}

const pointer = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');

/**
 * Problems found without evaluating: the size limits, and (strict mode) `+`, `-` and `*` with an empty list of
 * operands, `-` with more than two (a single non-list operand, `{"-": x}`, is allowed as in json-logic). Code `invalid_definition`, `path` the pointer of the offending call.
 */
export function validateExpr(expr: unknown, opts: { mode: 'legacy' | 'strict'; limits?: Limits }): Problem[] {
  const problems: Problem[] = [];
  const size = sizeProblem(expr, opts.limits ?? LOGIC_LIMITS);
  if (size) {
    problems.push({ level: 'error', code: 'invalid_definition', message: size.message, path: '' });
    return problems; // the walk below is only safe on an expression within the limits
  }
  if (opts.mode !== 'strict') return problems;
  const stack: [unknown, string][] = [[expr, '']];
  while (stack.length > 0) {
    const [v, path] = stack.pop()!;
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push([v[i], `${path}/${i}`]);
    } else if (isCall(v)) {
      const op = Object.keys(v)[0];
      const raw = v[op];
      const args = Array.isArray(raw) ? raw : undefined;
      if ((op === '+' || op === '*' || op === '-') && ((args !== undefined && args.length === 0) || (op === '-' && args !== undefined && args.length > 2))) {
        const need = op === '-' ? 'one or two operands' : 'at least one operand';
        problems.push({ level: 'error', code: 'invalid_definition', message: `"${op}" needs ${need}.`, path });
      }
      const seg = `${path}/${pointer(op)}`;
      if (op === 'var') continue; // the default (argument 1) is data, not an expression
      if (op === 'rule' && args !== undefined) {
        // the second argument is a record of input expressions, not a call
        const bound = args[1];
        if (bound !== null && typeof bound === 'object' && !Array.isArray(bound)) {
          for (const k of Object.keys(bound)) stack.push([(bound as Record<string, unknown>)[k], `${seg}/1/${pointer(k)}`]);
        }
        if (args.length > 0) stack.push([args[0], `${seg}/0`]);
        continue;
      }
      if (args === undefined) stack.push([raw, seg]);
      else for (let i = args.length - 1; i >= 0; i--) stack.push([args[i], `${seg}/${i}`]);
    }
    // A literal record (not one key) is data: the evaluator returns it as it is, so nothing inside it runs.
  }
  return problems;
}

/** UTF-8 byte length of a text without Buffer (the evaluator also runs in browsers). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4; // a surrogate pair
      i++;
    } else n += 3;
  }
  return n;
}
/** Is the text over `max` bytes? Cheap unless it is long. */
export const textOver = (s: string, max: number): boolean => s.length * 3 > max && utf8Length(s) > max;

/**
 * What a RangeError means. Only the JS stack running out is a depth limit; the engine's "Invalid string length" and
 * "Invalid array length" are the text and list caps; anything else is not a limit (null).
 */
export function classifyRangeError(e: RangeError): { limit: LogicLimit; message: string } | null {
  const m = e.message;
  if (/call stack/i.test(m)) return { limit: 'depth', message: 'A value is nested too deeply to process.' };
  if (/invalid string length/i.test(m)) return { limit: 'textBytes', message: 'A text grew past the engine limit.' };
  if (/invalid array length/i.test(m)) return { limit: 'listItems', message: 'A list grew past the engine limit.' };
  return null;
}
