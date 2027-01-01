// Publish checks (spec §2.13.9): everything about a stored definition that needs the table, the operations or the
// functions, plus the structural rules of the zod schema. One list, shared by FormsModule (publish, `/check`) and the
// builder's issues panel. Pure: the caller loads the context.
import { columnTypeSchema } from "@wb/types";
import type { ColumnDTO, FormCheckReport, FormField, isAssignable } from "@wb/types";
import { BINDABLE_COLUMN_TYPES, FIELD_TYPE_FOR_COLUMN, fieldTypeSchema } from "./columns.ts";
import { linkFilterRefs } from "./link-filter.ts";
import { formDefinitionSchema, UNIQUE_TYPES } from "./schema.ts";
import type { ParsedFormField } from "./schema.ts";
import { fieldRules } from "./types.ts";

/** One publish problem: `path` is a dotted definition path such as `sections.0.fields.2.rules.pattern`. */
export type FormProblem = FormCheckReport["problems"][number];

export type DefinitionCheckContext = {
  /** The bound table's columns (deleted ones included), or null for a form with no table. */
  columns: ColumnDTO[] | null;
  /** Tables a `link` field may target. A link's `rules.table` is a key (run-local) or an id (resolved), so hold both. */
  tableIds: Set<string>;
  /** `<connector>.<operation>` → whether the operation only reads. */
  operations: Map<string, { readOnly: boolean }>;
  /**
   * Function id → whether it is usable (has a published version and isn't archived), and, when given, the ids of its
   * versions (a pinned `rules.function.versionId` must be one of them).
   */
  functions: Map<string, { published: boolean; versions?: Set<string> }>;
  /** `isAssignable` of @wb/types, injected so this package has no runtime dependency on it. */
  isAssignable: typeof isAssignable;
  /** Optional table key → id map, so a bound link's `rules.table` may be written as a key. */
  tableKeyToId?: Map<string, string>;
  /** Optional table id → its (live) column keys, so a link field's `link_filter` can be checked against the target's columns. */
  tableColumns?: Map<string, Set<string>>;
};

/**
 * Longest `rules.pattern` a definition may carry. Patterns run against user input on the server, so a long pattern is
 * refused outright (spec §2.13.9 checks that a pattern compiles; this is the server-safety cap on top).
 */
export const MAX_PATTERN_LENGTH = 500;

// ---- pattern safety -------------------------------------------------------------------------------------------
// A tiny regex parser (enough of the syntax to reason about backtracking) and a set of structural rules. Character sets
// are bitmasks over ASCII plus one bit for "any other character".

const OTHER = 1n << 128n;
const ALL = (1n << 129n) - 1n;
const bit = (code: number): bigint => (code < 128 ? 1n << BigInt(code) : OTHER);
const range = (lo: number, hi: number): bigint => {
  let m = 0n;
  for (let c = lo; c <= Math.min(hi, 127); c++) m |= 1n << BigInt(c);
  if (hi > 127) m |= OTHER;
  return m;
};
const DIGIT = range(48, 57);
const WORD = DIGIT | range(65, 90) | range(97, 122) | bit(95);
const SPACE = [9, 10, 11, 12, 13, 32].reduce((m, c) => m | bit(c), 0n) | OTHER; // includes non-ASCII spaces

type Node =
  | { k: "set"; set: bigint }
  | { k: "zero" }
  | { k: "look"; inner: Node }
  | { k: "seq"; items: Node[] }
  | { k: "alt"; branches: Node[] }
  | { k: "rep"; node: Node; min: number; max: number };

/** The character code of a set holding exactly one ASCII character, else null. */
function singleOf(set: bigint): number | null {
  if (set === 0n || set === OTHER || (set & (set - 1n)) !== 0n) return null;
  for (let c = 0; c < 128; c++) if (set === 1n << BigInt(c)) return c;
  return null;
}

class PatternSyntax extends Error {}

function parsePattern(p: string): Node {
  let i = 0;
  const fail = (): never => {
    throw new PatternSyntax();
  };
  const escapeSet = (c: string): bigint | null => {
    switch (c) {
      case "d": return DIGIT;
      case "D": return ALL & ~DIGIT;
      case "w": return WORD;
      case "W": return ALL & ~WORD;
      case "s": return SPACE;
      case "S": return ALL & ~SPACE;
      default: return null;
    }
  };
  // Reads an escape after the backslash (i is on the char after it); returns a set, or null for a zero-width escape.
  const escape = (): bigint | null => {
    if (i >= p.length) fail();
    const c = p[i++];
    const cls = escapeSet(c);
    if (cls !== null) return cls;
    if (c === "b" || c === "B") return null;
    if (/[1-9]/.test(c)) return ALL; // backreference: could match anything
    if (c === "k") {
      if (p[i] === "<") i = p.indexOf(">", i) < 0 ? fail() : p.indexOf(">", i) + 1;
      return ALL;
    }
    if (c === "p" || c === "P") {
      if (p[i] === "{") i = p.indexOf("}", i) < 0 ? fail() : p.indexOf("}", i) + 1;
      return ALL;
    }
    const map: Record<string, number> = { n: 10, t: 9, r: 13, f: 12, v: 11, "0": 0 };
    if (c in map) return bit(map[c]);
    if (c === "x") {
      const m = /^[0-9a-fA-F]{2}/.exec(p.slice(i, i + 2));
      if (m) {
        i += 2;
        return bit(parseInt(m[0], 16));
      }
    }
    if (c === "u") {
      const m = /^(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/.exec(p.slice(i, i + 12));
      if (m) {
        i += m[0].length;
        return bit(parseInt(m[1] ?? m[2], 16));
      }
    }
    if (c === "c" && /[a-zA-Z]/.test(p[i] ?? "")) return bit(p.charCodeAt(i++) % 32);
    return bit(c.codePointAt(0)!);
  };
  const charClass = (): bigint => {
    let set = 0n;
    const negate = p[i] === "^";
    if (negate) i++;
    let closed = false;
    while (i < p.length) {
      if (p[i] === "]") {
        i++;
        closed = true;
        break;
      }
      const lo = classAtom();
      if (p[i] === "-" && i + 1 < p.length && p[i + 1] !== "]") {
        i++;
        const hi = classAtom();
        if (lo.single !== null && hi.single !== null) set |= range(lo.single, hi.single);
        else set |= lo.set | hi.set | bit(45);
      } else set |= lo.set;
    }
    if (!closed) fail();
    return negate ? ALL & ~set : set;
  };
  const classAtom = (): { set: bigint; single: number | null } => {
    if (p[i] === "\\") {
      i++;
      if (p[i] === "b") {
        i++;
        return { set: bit(8), single: 8 };
      }
      const set = escape() ?? 0n;
      return { set, single: singleOf(set) };
    }
    const cp = p.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    return { set: bit(cp), single: cp < 128 ? cp : null };
  };
  const quantifier = (): { min: number; max: number } | null => {
    const c = p[i];
    let q: { min: number; max: number } | null = null;
    if (c === "*") q = { min: 0, max: Infinity };
    else if (c === "+") q = { min: 1, max: Infinity };
    else if (c === "?") q = { min: 0, max: 1 };
    else if (c === "{") {
      const m = /^\{(\d{1,9})(?:(,)(\d{0,9}))?\}/.exec(p.slice(i, i + 24));
      if (!m) return null;
      const min = Number(m[1]);
      const max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
      i += m[0].length - 1;
      q = { min, max };
    }
    if (q) {
      i++;
      if (p[i] === "?") i++; // lazy
    }
    return q;
  };
  const atom = (depth: number): Node => {
    const c = p[i];
    if (c === "(") {
      i++;
      let look = false;
      const prefix = /^\?(?:<[=!]|[=!]|:|<[^>]+>)/.exec(p.slice(i, i + 64));
      if (prefix) {
        i += prefix[0].length;
        look = /^\?(?:<[=!]|[=!])/.test(prefix[0]);
      } else if (p[i] === "?") fail();
      const inner = alt(depth + 1);
      if (p[i] !== ")") fail();
      i++;
      return look ? { k: "look", inner } : inner;
    }
    if (c === "[") {
      i++;
      return { k: "set", set: charClass() };
    }
    if (c === ".") {
      i++;
      return { k: "set", set: ALL };
    }
    if (c === "^" || c === "$") {
      i++;
      return { k: "zero" };
    }
    if (c === "\\") {
      i++;
      const set = escape();
      return set === null ? { k: "zero" } : { k: "set", set };
    }
    if (c === "*" || c === "+" || c === "?") fail();
    const cp = p.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    return { k: "set", set: bit(cp) };
  };
  const seq = (depth: number): Node => {
    const items: Node[] = [];
    while (i < p.length && p[i] !== "|" && p[i] !== ")") {
      const before = i;
      let node = atom(depth);
      const q = quantifier();
      if (q) node = { k: "rep", node, min: q.min, max: q.max };
      items.push(node);
      if (i <= before) fail(); // never loop
    }
    return items.length === 1 ? items[0] : { k: "seq", items };
  };
  const alt = (depth: number): Node => {
    if (depth > 100) fail();
    const branches = [seq(depth)];
    while (p[i] === "|") {
      i++;
      branches.push(seq(depth));
    }
    return branches.length === 1 ? branches[0] : { k: "alt", branches };
  };
  const root = alt(0);
  if (i < p.length) fail(); // stray ")"
  return root;
}

type Info = { nullable: boolean; first: bigint; all: bigint; unbounded: boolean };

function info(n: Node): Info {
  switch (n.k) {
    case "set": return { nullable: false, first: n.set, all: n.set, unbounded: false };
    case "zero": case "look": return { nullable: true, first: 0n, all: 0n, unbounded: false };
    case "seq": {
      const r: Info = { nullable: true, first: 0n, all: 0n, unbounded: false };
      let stillFirst = true;
      for (const it of n.items) {
        const x = info(it);
        if (stillFirst) r.first |= x.first;
        if (!x.nullable) stillFirst = false;
        r.all |= x.all;
        r.unbounded ||= x.unbounded;
      }
      r.nullable = stillFirst;
      return r;
    }
    case "alt": {
      const r: Info = { nullable: false, first: 0n, all: 0n, unbounded: false };
      for (const b of n.branches) {
        const x = info(b);
        r.nullable ||= x.nullable;
        r.first |= x.first;
        r.all |= x.all;
        r.unbounded ||= x.unbounded;
      }
      return r;
    }
    case "rep": {
      const x = info(n.node);
      return { nullable: n.min === 0 || x.nullable, first: x.first, all: x.all, unbounded: x.unbounded || n.max === Infinity };
    }
  }
}

/** A repeated sequence that starts or ends with one mandatory character no other part can match delimits its iterations. */
function delimited(child: Node): boolean {
  if (child.k !== "seq") return false;
  const items = child.items.filter((x) => x.k !== "zero");
  if (items.length < 2) return false;
  for (const idx of [0, items.length - 1]) {
    const sep = items[idx];
    if (sep.k !== "set") continue;
    const others = items.filter((_, j) => j !== idx).reduce((m, x) => m | info(x).all, 0n);
    if ((sep.set & others) === 0n) return true;
  }
  return false;
}

function structural(n: Node): string | null {
  switch (n.k) {
    case "set": case "zero": return null;
    case "look": return structural(n.inner);
    case "rep": {
      const c = info(n.node);
      const hot = n.max === Infinity || n.max >= 10;
      if (c.unbounded && (n.max === Infinity || n.max >= 3) && !delimited(n.node)) {
        return "Nested quantifiers can take exponential time (for example (a+)+)";
      }
      if (hot && c.nullable) return "A repeated group that can match nothing can take exponential time (for example (a?)*)";
      if (hot && n.node.k === "alt") {
        const infos = n.node.branches.map(info);
        for (let a = 0; a < infos.length; a++) {
          for (let b = a + 1; b < infos.length; b++) {
            if ((infos[a].first & infos[b].first) !== 0n) return "Repeated overlapping alternatives can take exponential time (for example (a|a)+)";
          }
        }
      }
      return structural(n.node);
    }
    case "alt": {
      for (const b of n.branches) {
        const r = structural(b);
        if (r) return r;
      }
      return null;
    }
    case "seq": {
      let run = 0;
      let prev = 0n;
      for (const it of n.items) {
        if (it.k === "zero") continue;
        if (it.k === "rep" && it.max === Infinity && it.node.k === "set") {
          run = run > 0 && (prev & it.node.set) !== 0n ? run + 1 : 1;
          prev = it.node.set;
          if (run >= 3) return "Three adjacent unbounded quantifiers over overlapping characters take polynomial time (for example \\d*\\d*\\d*)";
        } else run = 0;
        const r = structural(it);
        if (r) return r;
      }
      return null;
    }
  }
}

/**
 * Why a pattern is unsafe to run on the server, or null. A heuristic for the obvious backtracking traps, not a proof:
 * the server must still cap the length of the input it runs a pattern on (Task 9). Rules, over a parsed pattern:
 * 1. longer than MAX_PATTERN_LENGTH (500) characters;
 * 2. a repeat that is unbounded or has a maximum of 3 or more, over a body that contains an unbounded quantifier at any
 *    depth: `(a+)+`, `(\w+\s?)*`, `(x{2,})+`, `(a+){1,30}`, `(.*a){3}`, unless the body starts or ends with one mandatory
 *    character that nothing else in the body can match (a fixed separator), which keeps it linear:
 *    `^[a-z0-9]+(-[a-z0-9]+)*$`, `^(\d+,)*\d+$`, `^(\w+\s)*\w+$`;
 * 3. an unbounded repeat (or a maximum of 10 or more) over a body that can match the empty string: `(a?)*`, `(a|b?)*`;
 * 4. such a repeat over an alternation whose branches can start with the same character (classes, `.` and prefixes
 *    included): `(a|a)+`, `(\w|\d)+`, `(.|\s)*`, `(a|aa)+`, `(a|a?)+`;
 * 5. three or more adjacent unbounded quantifiers over overlapping characters: `\d*\d*\d*`.
 * Syntax the parser does not understand yields null here (the compile check reports invalid patterns). Never throws.
 */
export function unsafePattern(pattern: string): string | null {
  if (pattern.length > MAX_PATTERN_LENGTH) return `Pattern is longer than ${MAX_PATTERN_LENGTH} characters`;
  try {
    return structural(parsePattern(pattern));
  } catch {
    return null;
  }
}

const MAX_DEPTH = 64;
const MAX_SIZE = 1_000_000;

/** Iterative walk (no recursion): a problem message when the value is too deep or too large, else null. */
function tooBig(value: unknown): string | null {
  const stack: [unknown, number][] = [[value, 1]];
  let size = 0;
  while (stack.length > 0) {
    const [v, depth] = stack.pop()!;
    if (typeof v === "string") size += v.length;
    else if (v !== null && typeof v === "object") {
      if (depth > MAX_DEPTH) return "Definition is too deeply nested";
      const entries = Array.isArray(v) ? v.map((x): [string, unknown] => ["", x]) : Object.entries(v);
      for (const [k, x] of entries) {
        size += k.length + 1;
        stack.push([x, depth + 1]);
      }
    } else size += 1;
    if (size > MAX_SIZE) return "Definition is too large";
  }
  return null;
}

type Cond = unknown;

/** The `==` comparisons of a condition that must all hold: the condition itself or the operands of a top-level `and`. */
function conjuncts(c: Cond): Cond[] {
  if (c && typeof c === "object" && !Array.isArray(c) && "and" in c && Array.isArray((c as { and: unknown }).and)) {
    return (c as { and: Cond[] }).and.flatMap(conjuncts);
  }
  return [c];
}

/** `{"==": [{var: X}, constant]}` (either operand order) as [X, constant]. */
function varEquals(c: Cond): [string, unknown] | null {
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const args = (c as { "=="?: unknown })["=="];
  if (!Array.isArray(args) || args.length !== 2) return null;
  const isConst = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
  const isVar = (v: unknown) => !!v && typeof v === "object" && Object.keys(v).length === 1 && "var" in v;
  const [a, b] = args;
  if (isVar(a) && isConst(b)) return [JSON.stringify(a), b];
  if (isVar(b) && isConst(a)) return [JSON.stringify(b), a];
  return null;
}

/** Provably never both true: some conjunct of one and some conjunct of the other compare the same `var` to different constants. */
function exclusive(a: Cond[], b: Cond[]): boolean {
  const ea = a.flatMap(conjuncts).map(varEquals);
  const eb = b.flatMap(conjuncts).map(varEquals);
  return ea.some((x) => x && eb.some((y) => y && x[0] === y[0] && x[1] !== y[1]));
}

const ROOT_ERROR = (message: string): FormProblem[] => [{ path: "", message }];

/**
 * Publish problems of a stored definition (empty when it can be published). Never throws: a definition nested deeper
 * than 64 levels or larger than 1 MB is one root problem, and so is any unexpected error while checking. Shape and
 * structure come from `formDefinitionSchema` (a shape problem stops the run: the rest needs a parsed definition); then
 * per rule: at least one section; column bindings (exists, not deleted, not a status/system column, the field's type
 * only tightens the column's, constraints included, via `ctx.isAssignable(..., {constraints: "check"})`; `unique` on a
 * supported type; `options_by` values are column choices; a bound link keeps the column's target and is single-valued;
 * one saved field per column); options sources (run-local, read-only operation); link target tables; pattern safety;
 * operations and functions exist (functions published); `on_change` triggers name fields.
 *
 * Duplicate bindings follow `planFormWrites`: fields that are never written (computed, read-only, `visible_if: false`,
 * or in a section with `visible_if: false`) don't count, and two bindings whose `visible_if` conditions (field and
 * section) are provably exclusive don't clash. Provable means simple: one condition is `var == a`, the other `var == b`
 * on the same var with different constants (inside `and` too). Any other pair of conditions is still reported.
 */
export function checkDefinition(def: unknown, ctx: DefinitionCheckContext): FormProblem[] {
  const big = tooBig(def);
  if (big) return ROOT_ERROR(big);
  try {
    return checkParsed(def, ctx);
  } catch {
    return ROOT_ERROR("Definition couldn't be checked");
  }
}

function checkParsed(def: unknown, ctx: DefinitionCheckContext): FormProblem[] {
  const problems: FormProblem[] = [];
  const seen = new Set<string>();
  const add = (path: (string | number)[], message: string) => {
    const p = path.join(".");
    if (seen.has(`${p}|${message}`)) return;
    seen.add(`${p}|${message}`);
    problems.push({ path: p, message });
  };

  const parsed = formDefinitionSchema.safeParse(def);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) add(issue.path.map((k) => (typeof k === "symbol" ? String(k) : k)), issue.message);
    return problems;
  }
  const d = parsed.data;
  if (d.sections.length === 0) add(["sections"], "A form needs at least one section");

  const byKey = ctx.columns ? new Map(ctx.columns.map((c) => [c.key, c])) : null;
  // column key → the saved bindings so far (field key and the conditions that show the field)
  const bound = new Map<string, { field: string; conds: Cond[] }[]>();
  const topKeys = new Set(d.sections.flatMap((s) => s.fields.map((f) => f.key)));
  let sectionCond: Cond[] = [];
  let sectionHidden = false;

  // Track R Task 57: `as_of_field` names a top-level date or datetime field (its value picks the rule versions).
  const asOfKey = d.settings.as_of_field;
  if (asOfKey !== undefined && asOfKey !== null) {
    const f = d.sections.flatMap((sec) => sec.fields).find((x) => x.key === asOfKey);
    const t = f ? (f.type ?? (f.column !== undefined && byKey?.get(f.column) ? FIELD_TYPE_FOR_COLUMN[byKey.get(f.column)!.type] : undefined)) : undefined;
    if (!f) add(["settings", "as_of_field"], `Field "${asOfKey}" doesn't exist`);
    else if (t !== "date" && t !== "datetime") add(["settings", "as_of_field"], `Field "${asOfKey}" must be a date or datetime field`);
  }

  // Track R Task 58: saving on change edits one stored row, so the form needs a table (start and transition forms are checked by the server).
  if (d.settings.save === "change" && ctx.columns === null) add(["settings", "save"], "Saving on change needs a form bound to a table");

  const checkOperation = (path: (string | number)[], op: string) => {
    if (!ctx.operations.has(op)) add(path, `Operation "${op}" doesn't exist`);
  };

  const checkColumn = (f: ParsedFormField, at: (string | number)[]) => {
    const column = byKey?.get(f.column!);
    if (!byKey) return add([...at, "column"], "This form has no table, so fields can't bind a column");
    if (!column || column.deletedAt !== null) return add([...at, "column"], `Column "${f.column}" doesn't exist`);
    if (column.isSystem || !BINDABLE_COLUMN_TYPES.includes(column.type)) {
      return add([...at, "column"], `Column "${f.column}" (${column.type}) can't be bound to a form field`);
    }
    const writes = f.type !== "computed" && f.read_only !== true && f.visible_if !== false && !sectionHidden;
    if (writes) {
      const conds = [...sectionCond, ...(f.visible_if === undefined || f.visible_if === true ? [] : [f.visible_if])];
      const list = bound.get(column.key) ?? [];
      const clash = list.find((b) => !exclusive(b.conds, conds));
      if (clash) add([...at, "column"], `Column "${column.key}" is already bound by field "${clash.field}" (only the last would be saved)`);
      list.push({ field: f.key, conds });
      bound.set(column.key, list);
    }
    const rules = fieldRules(f);
    const type = f.type ?? FIELD_TYPE_FOR_COLUMN[column.type]!;
    if (type !== "computed") {
      const from = fieldTypeSchema({ ...f, type } as FormField, column);
      if (from) {
        const res = ctx.isAssignable(from, columnTypeSchema(column), { constraints: "check" });
        if (!res.ok) add([...at, "type"], `A ${type} field can only tighten column "${column.key}" (${column.type}), not change it${res.issues[0] ? `: ${res.issues[0].message}` : ""}`);
      }
    }
    if (f.unique && !UNIQUE_TYPES.has(type)) add([...at, "unique"], `unique is not supported for ${type}`);
    if (rules.options_by && (column.type === "single_select" || column.type === "multi_select")) {
      const choices = new Set((column.options?.choices ?? []).map((c) => String(c.value)));
      const bad = Object.values(rules.options_by.map).flat().find((o) => !choices.has(String(o.value)));
      if (bad) add([...at, "rules", "options_by"], `Option "${bad.value}" isn't an option of column "${column.key}"`);
    }
    if (column.type === "link" && rules.table !== undefined) {
      const target = ctx.tableKeyToId?.get(rules.table) ?? rules.table;
      if (target !== column.linkTableId) add([...at, "rules", "table"], `Column "${column.key}" links to another table`);
    }
    if ((column.type === "link" || column.type === "member") && rules.multiple !== undefined) {
      add([...at, "rules", "multiple"], "multiple is only for run-local fields");
    }
  };

  const checkField = (f: ParsedFormField, at: (string | number)[]) => {
    const rules = fieldRules(f);
    const boundLink = f.column !== undefined && byKey?.get(f.column)?.type === "link";
    if (f.column !== undefined) checkColumn(f, at);
    if (rules.options_source) {
      const op = rules.options_source.operation;
      if (f.column !== undefined) add([...at, "rules", "options_source"], "options_source is only for run-local fields");
      else if (!ctx.operations.has(op)) add([...at, "rules", "options_source"], `Operation "${op}" doesn't exist`);
      else if (!ctx.operations.get(op)!.readOnly) add([...at, "rules", "options_source"], `Operation "${op}" isn't read-only`);
    }
    if (rules.table !== undefined && !boundLink && !ctx.tableIds.has(rules.table)) add([...at, "rules", "table"], `Table "${rules.table}" doesn't exist`);
    if (rules.link_filter !== undefined) {
      const refs = linkFilterRefs(rules.link_filter);
      const bound = f.column !== undefined ? byKey?.get(f.column) : undefined;
      const tableRef = bound?.type === "link" ? (bound.linkTableId ?? undefined) : rules.table !== undefined ? (ctx.tableKeyToId?.get(rules.table) ?? rules.table) : undefined;
      const targetCols = tableRef !== undefined ? ctx.tableColumns?.get(tableRef) : undefined;
      if ((f.type ?? (bound ? "link" : undefined)) !== "link") add([...at, "rules", "link_filter"], "link_filter is only for link fields");
      if (targetCols) {
        const missing = refs.columns.find((c) => !targetCols.has(c));
        if (missing) add([...at, "rules", "link_filter"], `Column "${missing}" isn't a column of the linked table`);
      }
      const gone = refs.formFields.find((k) => !topKeys.has(k));
      if (gone) add([...at, "rules", "link_filter"], `Field "${gone}" doesn't exist in this form`);
      if (refs.formFields.includes(f.key)) add([...at, "rules", "link_filter"], "link_filter can't read its own field");
    }
    if (rules.pattern !== undefined) {
      const why = unsafePattern(rules.pattern);
      if (why) add([...at, "rules", "pattern"], why);
    }
    if (f.type === "verification") {
      for (const k of ["read_only", "read_only_if", "default", "prefill"] as const) {
        if ((f as Record<string, unknown>)[k] !== undefined) add([...at, k], `A verification field can't use ${k}`);
      }
    }
    if (f.type === "verification" && rules.operation) checkOperation([...at, "rules", "operation"], rules.operation);
    if (rules.function) {
      const fn = ctx.functions.get(rules.function.functionId);
      if (!fn) add([...at, "rules", "function"], `Function "${rules.function.functionId}" doesn't exist`);
      else if (!fn.published) add([...at, "rules", "function"], `Function "${rules.function.functionId}" isn't published`);
      else if (rules.function.versionId && fn.versions && !fn.versions.has(rules.function.versionId))
        add([...at, "rules", "function"], `Function version "${rules.function.versionId}" isn't a version of this function`);
    }
    if (f.type === "group") f.fields?.forEach((child, ci) => checkField(child, [...at, "fields", ci]));
  };

  d.sections.forEach((sec, si) => {
    sectionHidden = sec.visible_if === false;
    sectionCond = sec.visible_if === null || sec.visible_if === true || sec.visible_if === false ? [] : [sec.visible_if];
    sec.fields.forEach((f, fi) => checkField(f as ParsedFormField, ["sections", si, "fields", fi]));
  });
  d.actions.forEach((a, ai) => {
    checkOperation(["actions", ai, "operation"], a.operation);
    if ("on_change" in a.trigger) {
      a.trigger.on_change.forEach((k, ki) => {
        if (!topKeys.has(k)) add(["actions", ai, "trigger", "on_change", ki], `Field "${k}" doesn't exist`);
      });
    }
  });
  return problems;
}
