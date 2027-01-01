// The printer (spec §4.5): a JSON expression as its readable sentence, `(visit_km + base_km_per_day) × rate_per_km`.
// Anything with no text form (an operator outside the allowlist, a malformed argument list) prints as `⟨json …⟩`, which
// the parser refuses.
import { BARE_PATH, CALL_ALIASES, IDENTIFIER, KEYWORDS, isOperator } from './names.ts';

// Binding strength; a child below the level its place needs is parenthesised.
const OR = 1, AND = 2, NOT = 3, CMP = 4, ADD = 5, MUL = 6, NEG = 7, ATOM = 8;

interface Printed {
  text: string;
  level: number;
  /** The infix/prefix operator the text was built from (so a same-operator first operand is parenthesised, not flattened). */
  op?: string;
}

const CMP_OPS = new Set(['==', '===', '!=', '!==', '>', '>=', 'in']);
const SYMBOL: Record<string, string> = { '*': '×' };
const has = Object.prototype.hasOwnProperty;
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function printExpr(expr: unknown, scope?: { params?: string[] }): string {
  const params = new Set(scope?.params ?? []);
  const fallback = (v: unknown): Printed => ({ text: `⟨json ${safeJson(v)}⟩`, level: ATOM });
  const wrap = (p: Printed, min: number) => (p.level < min ? `(${p.text})` : p.text);
  const at = (v: unknown, min: number) => wrap(pr(v), min);

  const record = (o: Record<string, unknown>): Printed => {
    const parts = Object.keys(o).map((k) => `${IDENTIFIER.test(k) ? k : JSON.stringify(k)}: ${at(o[k], OR)}`);
    return { text: `{${parts.join(', ')}}`, level: ATOM };
  };

  const call = (name: string, args: unknown[]): Printed => ({ text: `${name}(${args.map((a) => at(a, OR)).join(', ')})`, level: ATOM });

  function infix(op: string, args: unknown[], level: number, compare: boolean): Printed {
    const parts = args.map((a, i) => {
      const p = pr(a);
      const first = i === 0 && !compare;
      // A first operand of the same flattenable operator would read back as one longer chain.
      const needs = first ? level : level + 1;
      return p.level < needs || (first && p.op === op) ? `(${p.text})` : p.text;
    });
    return { text: parts.join(` ${SYMBOL[op] ?? op} `), level, op };
  }

  function operator(op: string, raw: unknown, node: unknown): Printed {
    if (op === 'var' || op === 'param') {
      if (typeof raw === 'string') {
        const bare = BARE_PATH.test(raw) && !KEYWORDS.has(raw) && (op === 'param' ? params.has(raw) : !params.has(raw));
        return bare ? { text: raw, level: ATOM } : call(op, [raw]);
      }
      // `var(path, default)`; a one-item list holding a text is not written as a call (`var("a")` is the bare form), it is the record
      if (Array.isArray(raw) && (raw.length !== 1 || typeof raw[0] !== 'string')) return call(op, raw);
      // Any other argument (`{param: {var: a}}`, `{var: ["a"]}`: a name that is not a text, a one-text list) is the record it is, as for any other operator below; the parser reads it back as exactly that
      return record(node as Record<string, unknown>);
    }
    // An operator whose argument is not a list has no sentence form that reads back unwrapped (`not x` reads back as
    // `{"!": [x]}`), so it prints as the record it is, `{"!": x}` or `{if: a}`; the parser reads that record back as the
    // same expression.
    if (!Array.isArray(raw)) return record(node as Record<string, unknown>);
    const n = raw.length;
    switch (op) {
      case 'rule':
        // The input map and the options are records, never calls, even when a key is an operator's name.
        return { text: `rule(${raw.map((a, i) => (i >= 1 && isPlainObject(a) ? record(a).text : at(a, OR))).join(', ')})`, level: ATOM };
      case '+': case '*': case 'and': case 'or':
        if (n >= 2) return infix(op, raw, op === 'or' ? OR : op === 'and' ? AND : op === '+' ? ADD : MUL, false);
        return op === 'and' || op === 'or' ? call(op, raw) : fallback(node);
      case '-':
        if (n === 1) {
          const child = raw[0];
          // `-5` is the number minus five; the negation of five is `-(5)`.
          const text = typeof child === 'number' ? `(${pr(child).text})` : at(child, ATOM);
          return { text: `-${text}`, level: NEG, op: 'neg' };
        }
        return n === 2 ? infix(op, raw, ADD, false) : fallback(node);
      case '/': case '%':
        return n === 2 ? infix(op, raw, MUL, false) : fallback(node);
      case '<': case '<=':
        return n === 2 || n === 3 ? infix(op, raw, CMP, true) : fallback(node);
      case '==': case '===': case '!=': case '!==': case '>': case '>=':
        return n === 2 ? infix(op, raw, CMP, true) : fallback(node);
      case 'in':
        return n === 2 ? infix(op, raw, CMP, true) : call(op, raw);
      case '!':
        return n === 1 ? { text: `not ${at(raw[0], NOT)}`, level: NOT, op: 'not' } : fallback(node);
      default:
        return call(has.call(CALL_ALIASES, op) ? CALL_ALIASES[op] : op, raw);
    }
  }

  function pr(v: unknown): Printed {
    if (v === null || v === undefined) return { text: 'null', level: ATOM };
    switch (typeof v) {
      case 'number':
        return Number.isFinite(v) ? { text: Object.is(v, -0) ? '-0' : String(v), level: ATOM } : fallback(v);
      case 'string':
        return { text: JSON.stringify(v), level: ATOM };
      case 'boolean':
        return { text: String(v), level: ATOM };
      case 'object': {
        if (Array.isArray(v)) return { text: `[${v.map((x) => at(x, OR)).join(', ')}]`, level: ATOM };
        const keys = Object.keys(v);
        if (keys.length === 1 && isOperator(keys[0])) return operator(keys[0], (v as Record<string, unknown>)[keys[0]], v);
        // One key holding a list reads as a call to an unknown operator: it has no text form.
        if (keys.length === 1 && Array.isArray((v as Record<string, unknown>)[keys[0]])) return fallback(v);
        return record(v as Record<string, unknown>);
      }
      default:
        return fallback(v);
    }
  }

  try {
    return pr(expr).text;
  } catch (e) {
    if (e instanceof RangeError) return '⟨expression too deeply nested to print⟩';
    throw e;
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? 'null';
  } catch {
    return 'null';
  }
}
