// The parser (spec §4.5): hand-written recursive descent over a tokenizer that records offsets. Text parses back to the
// JSON `printExpr` came from. Errors carry the offset and the 1-based line and column.
import { ALIAS_TARGETS, isOperator } from './names.ts';
import { Dec } from '../decimal.ts';

interface ParseError {
  message: string;
  offset: number;
  line: number;
  column: number;
}
export type ParseResult = { ok: true; expr: unknown } | { ok: false; error: ParseError };

type Kind = 'num' | 'str' | 'name' | 'sym' | 'end';
interface Token {
  kind: Kind;
  text: string;
  offset: number;
}

class Failure extends Error {
  readonly offset: number;
  constructor(message: string, offset: number) {
    super(message);
    this.offset = offset;
  }
}

const SYMBOLS = ['===', '!==', '==', '!=', '<=', '>=', '<', '>', '+', '-', '*', '×', '/', '÷', '%', '(', ')', '[', ']', '{', '}', ',', ':'];
const NUMBER = /^[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*/;

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++;
      continue;
    }
    const rest = text.slice(i, i + 64);
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) throw new Failure('Unterminated text.', i);
      const raw = text.slice(i, j + 1);
      try {
        JSON.parse(raw);
      } catch {
        throw new Failure('Invalid text or escape.', i);
      }
      out.push({ kind: 'str', text: raw, offset: i });
      i = j + 1;
      continue;
    }
    const num = NUMBER.exec(text.slice(i));
    if (num) {
      if (/[A-Za-z_]/.test(text[i + num[0].length] ?? '')) throw new Failure('A number cannot run into a name.', i + num[0].length);
      out.push({ kind: 'num', text: num[0], offset: i });
      i += num[0].length;
      continue;
    }
    const name = NAME.exec(text.slice(i));
    if (name) {
      out.push({ kind: 'name', text: name[0], offset: i });
      i += name[0].length;
      continue;
    }
    const sym = SYMBOLS.find((s) => rest.startsWith(s));
    if (sym) {
      out.push({ kind: 'sym', text: sym, offset: i });
      i += sym.length;
      continue;
    }
    throw new Failure(`Unexpected character "${c}".`, i);
  }
  out.push({ kind: 'end', text: '', offset: text.length });
  return out;
}

/** A record with data keys only (`__proto__` is an own property, never the prototype). */
function record(entries: [string, unknown][]): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const [k, v] of entries) Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  return o;
}

/**
 * A numeral as a JSON number, refused when the number would not be the one written: past the double range (1e400 is
 * Infinity, stored as null) or with more digits than a double keeps (12345678901234567890, 0.1000000000000000000001).
 */
function numberOf(text: string, offset: number): number {
  const n = Number(text);
  const exact = Number.isFinite(n) ? Dec.tryFrom(text) : null;
  if (exact === null || !exact.eq(Dec.from(n))) throw new Failure(`The number ${text.length > 40 ? `${text.slice(0, 40)}...` : text} cannot be kept exactly; write fewer digits.`, offset);
  return n;
}

const CMP_SYMS = new Set(['==', '===', '!=', '!==', '<', '<=', '>', '>=']);

class Parser {
  private readonly toks: Token[];
  private readonly params: ReadonlySet<string>;
  private p = 0;
  constructor(toks: Token[], params: ReadonlySet<string>) {
    this.toks = toks;
    this.params = params;
  }
  private get tok(): Token {
    return this.toks[this.p];
  }
  private is(kind: Kind, text: string): boolean {
    return this.tok.kind === kind && this.tok.text === text;
  }
  private isWord(w: string): boolean {
    return this.is('name', w);
  }
  private describe(t: Token): string {
    return t.kind === 'end' ? 'the end of the text' : `"${t.text}"`;
  }
  private expect(text: string): void {
    if (!this.is('sym', text)) throw new Failure(`Expected "${text}" but found ${this.describe(this.tok)}.`, this.tok.offset);
    this.p++;
  }

  parseAll(): unknown {
    const e = this.or();
    if (this.tok.kind !== 'end') throw new Failure(`Unexpected ${this.describe(this.tok)} after the expression.`, this.tok.offset);
    return e;
  }

  private or(): unknown {
    let cur = this.and();
    let open = false;
    while (this.isWord('or')) {
      this.p++;
      const rhs = this.and();
      if (open) (cur as { or: unknown[] }).or.push(rhs);
      else {
        cur = { or: [cur, rhs] };
        open = true;
      }
    }
    return cur;
  }
  private and(): unknown {
    let cur = this.not();
    let open = false;
    while (this.isWord('and')) {
      this.p++;
      const rhs = this.not();
      if (open) (cur as { and: unknown[] }).and.push(rhs);
      else {
        cur = { and: [cur, rhs] };
        open = true;
      }
    }
    return cur;
  }
  private not(): unknown {
    if (this.isWord('not')) {
      this.p++;
      return { '!': [this.not()] };
    }
    return this.comparison();
  }
  private comparison(): unknown {
    const left = this.additive();
    const t = this.tok;
    const op = t.kind === 'sym' && CMP_SYMS.has(t.text) ? t.text : this.isWord('in') ? 'in' : undefined;
    if (op === undefined) return left;
    this.p++;
    const args = [left, this.additive()];
    const node = { [op]: args };
    while (true) {
      const n = this.tok;
      const next = n.kind === 'sym' && CMP_SYMS.has(n.text) ? n.text : this.isWord('in') ? 'in' : undefined;
      if (next === undefined) return node;
      // A chain is a "between" test, three operands at most (the printer has no text for more).
      if (next === op && (op === '<' || op === '<=') && args.length < 3) {
        this.p++;
        args.push(this.additive());
      } else throw new Failure('Comparisons cannot be chained (only "a < b < c" and "a <= b <= c" can).', n.offset);
    }
  }
  private additive(): unknown {
    return this.binary(['+', '-'], '+', () => this.multiplicative());
  }
  private multiplicative(): unknown {
    return this.binary(['*', '×', '/', '÷', '%'], '*', () => this.unary());
  }
  /** Left-associative; consecutive uses of the one flattenable operator (`+`, `*`) make one n-ary node. */
  private binary(syms: string[], flat: string, operand: () => unknown): unknown {
    let cur = operand();
    let open = false;
    let curOp = '';
    while (this.tok.kind === 'sym' && syms.includes(this.tok.text)) {
      const raw = this.tok.text;
      const op = raw === '×' ? '*' : raw === '÷' ? '/' : raw;
      this.p++;
      const rhs = operand();
      if (open && op === curOp && op === flat) (cur as Record<string, unknown[]>)[op].push(rhs);
      else {
        cur = { [op]: [cur, rhs] };
        open = true;
        curOp = op;
      }
    }
    return cur;
  }
  private unary(): unknown {
    if (this.is('sym', '-')) {
      this.p++;
      if (this.tok.kind === 'num') {
        const n = numberOf(`-${this.tok.text}`, this.tok.offset);
        this.p++;
        return n;
      }
      return { '-': [this.unary()] };
    }
    return this.atom();
  }

  private list(close: string, item: () => void): void {
    if (this.is('sym', close)) {
      this.p++;
      return;
    }
    while (true) {
      item();
      if (this.is('sym', ',')) {
        this.p++;
        continue;
      }
      this.expect(close);
      return;
    }
  }

  private atom(): unknown {
    const t = this.tok;
    if (t.kind === 'num') {
      this.p++;
      return numberOf(t.text, t.offset);
    }
    if (t.kind === 'str') {
      this.p++;
      return JSON.parse(t.text);
    }
    if (t.kind === 'sym') {
      if (t.text === '(') {
        this.p++;
        const e = this.or();
        this.expect(')');
        return e;
      }
      if (t.text === '[') {
        this.p++;
        const items: unknown[] = [];
        this.list(']', () => items.push(this.or()));
        return items;
      }
      if (t.text === '{') {
        this.p++;
        const entries: [string, unknown][] = [];
        this.list('}', () => {
          const k = this.tok;
          if (k.kind === 'str') entries.push([JSON.parse(k.text) as string, undefined]);
          else if (k.kind === 'name' && !k.text.includes('.')) entries.push([k.text, undefined]);
          else throw new Failure(`Expected a field name but found ${this.describe(k)}.`, k.offset);
          this.p++;
          this.expect(':');
          entries[entries.length - 1][1] = this.or();
        });
        return record(entries);
      }
    }
    if (t.kind === 'name') return this.name(t);
    throw new Failure(t.kind === 'end' ? 'Expected an expression but the text ended.' : `Unexpected ${this.describe(t)}; expected an expression.`, t.offset);
  }

  private name(t: Token): unknown {
    const w = t.text;
    if (w === 'true' || w === 'false' || w === 'null') {
      this.p++;
      return w === 'null' ? null : w === 'true';
    }
    if (w === 'and' || w === 'or' || w === 'in') {
      if (this.toks[this.p + 1].kind === 'sym' && this.toks[this.p + 1].text === '(') return this.call(t);
      throw new Failure(`Unexpected "${w}"; expected an expression.`, t.offset);
    }
    if (w === 'not') {
      // handled by `not()`; reached only where a prefix `not` is not allowed
      throw new Failure('"not" cannot start here; put it before a whole condition.', t.offset);
    }
    if (this.toks[this.p + 1].kind === 'sym' && this.toks[this.p + 1].text === '(') return this.call(t);
    this.p++;
    return this.params.has(w) ? { param: w } : { var: w };
  }

  private call(t: Token): unknown {
    const name = ALIAS_TARGETS[t.text] ?? t.text;
    if (!isOperator(name) || t.text.includes('.')) throw new Failure(`Unknown function "${t.text}".`, t.offset);
    this.p += 2; // name and "("
    const args: unknown[] = [];
    this.list(')', () => args.push(this.or()));
    if ((name === 'var' || name === 'param') && args.length === 1 && typeof args[0] === 'string') return { [name]: args[0] };
    return { [name]: args };
  }
}

export function parseExpr(text: string, scope?: { params?: string[] }): ParseResult {
  const fail = (message: string, offset: number): ParseResult => {
    const before = text.slice(0, offset);
    const line = before.split('\n').length;
    const column = offset - (before.lastIndexOf('\n') + 1) + 1;
    return { ok: false, error: { message, offset, line, column } };
  };
  try {
    const expr = new Parser(tokenize(text), new Set(scope?.params ?? [])).parseAll();
    return { ok: true, expr };
  } catch (e) {
    if (e instanceof Failure) return fail(e.message, e.offset);
    if (e instanceof RangeError) return fail('The text is nested too deeply.', 0);
    throw e;
  }
}
