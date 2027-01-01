import type { TypeIssue, TypeSchema, WbType } from './model.ts';
import { IMPLIED_FORMAT, impliedItems } from './validate.ts';

// Design-time type checks (D13, spec §2.9): can a value described by `from` be written where `to` is expected?
// A recursive walk over the TypeSchema subset. Paths: root '', object properties joined with '.', list items '[]'.

export interface AssignableOptions {
  /** 'ignore' (default): length/range/pattern constraints are runtime-only. 'check': `from` must tighten `to`. */
  constraints?: 'ignore' | 'check';
}

/** String kinds that widen into free text (`text`, `long_text`). */
const INTO_TEXT: ReadonlySet<WbType> = new Set<WbType>(['text', 'long_text', 'email', 'url', 'phone', 'select', 'status', 'member']);
const TEXT_TARGETS: ReadonlySet<WbType> = new Set<WbType>(['text', 'long_text']);
const NUMERIC: ReadonlySet<WbType> = new Set<WbType>(['number', 'currency']);
/** Kinds whose values are arrays. */
const LIST_KINDS: ReadonlySet<WbType> = new Set<WbType>(['list', 'multi_select', 'file']);

function isNullable(schema: TypeSchema): boolean {
  return Array.isArray(schema.type) && schema.type.includes('null');
}

/** `list` whose items are `select`, which is interchangeable with `multi_select`. */
function isListOfSelect(schema: TypeSchema): boolean {
  return schema['x-wb-type'] === 'list' && schema.items?.['x-wb-type'] === 'select';
}

/** A short label for messages and declarations: `select<a|b>`, `link<T>`, `status<W>`, `list<number>`, `object`, … */
export function typeLabel(schema: TypeSchema): string {
  const kind = schema['x-wb-type'];
  switch (kind) {
    case 'select':
    case 'multi_select': {
      const options = schema['x-wb-options'];
      return options ? `${kind}<${options.join('|')}>` : kind;
    }
    case 'link':
      return schema['x-wb-table'] !== undefined ? `link<${schema['x-wb-table']}>` : 'link';
    case 'status':
      return schema['x-wb-workflow'] !== undefined ? `status<${schema['x-wb-workflow']}>` : 'status';
    case 'list':
      return schema.items ? `list<${typeLabel(schema.items)}>` : 'list';
    default:
      return kind;
  }
}

function kindsCompatible(from: TypeSchema, to: TypeSchema): boolean {
  const f = from['x-wb-type'];
  const t = to['x-wb-type'];
  if (f === t) return true;
  if (TEXT_TARGETS.has(t) && INTO_TEXT.has(f)) return true;
  if (NUMERIC.has(f) && NUMERIC.has(t)) return true;
  if (f === 'multi_select' && isListOfSelect(to)) return true;
  if (t === 'multi_select' && isListOfSelect(from)) return true;
  return false;
}

function kindMismatchMessage(from: TypeSchema, to: TypeSchema): string {
  const fromList = LIST_KINDS.has(from['x-wb-type']);
  const toList = LIST_KINDS.has(to['x-wb-type']);
  if (toList && !fromList) return 'Expected a list, got a single value';
  if (fromList && !toList) return 'Expected a single value, got a list';
  return `Expected ${typeLabel(to)}, got ${typeLabel(from)}`;
}

/** Kinds whose values are option picks: `select`, and the option lists `multi_select` / `list<select>`. */
function isOptionKind(schema: TypeSchema): boolean {
  return schema['x-wb-type'] === 'select' || schema['x-wb-type'] === 'multi_select' || isListOfSelect(schema);
}

/** A link in its read shape (`LinkRef {id, title}`, human decision 2026-09-28) rather than a plain id string. */
function isLinkRef(schema: TypeSchema): boolean {
  return schema['x-wb-type'] === 'link' && schema.properties !== undefined;
}

/**
 * The values a select admits, as validate reads them: its `x-wb-options` and the string members of its `enum` (with
 * both, only the values in both); undefined = unconstrained.
 */
function selectValues(schema: TypeSchema): string[] | undefined {
  const options = schema['x-wb-options'];
  const enumValues = schema.enum?.filter((v): v is string => typeof v === 'string');
  if (enumValues === undefined) return options;
  if (options === undefined) return enumValues;
  const allowed = new Set(options);
  return enumValues.filter((v) => allowed.has(v));
}

/** Declared values of an option kind (for lists: the items', else the node's own options); undefined = unconstrained. */
function optionsOf(schema: TypeSchema): string[] | undefined {
  if (schema['x-wb-type'] === 'select') return selectValues(schema);
  return (schema.items && selectValues(schema.items)) ?? schema['x-wb-options'];
}

function display(values: readonly unknown[]): string {
  return values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(', ');
}

const valueKey = (v: unknown): string => JSON.stringify(v) ?? String(v);

function joinPath(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`;
}

interface WalkContext {
  /** Set on the items of an option list whose options were already checked at the list level (no double report). */
  optionsChecked?: boolean;
}

/** Rule 3a/3b: options subset for option kinds; enum subset otherwise. Returns nothing; pushes issues. */
function checkValues(from: TypeSchema, to: TypeSchema, path: string, ctx: WalkContext, issues: TypeIssue[]): void {
  if (ctx.optionsChecked) return;
  const expected = typeLabel(to);
  const targetOptions = isOptionKind(to) ? optionsOf(to) : undefined;
  if (targetOptions !== undefined) {
    const sourceOptions = isOptionKind(from) ? optionsOf(from) : undefined;
    if (sourceOptions === undefined) {
      issues.push({ path, expected, message: `Any option, but the target allows only: ${targetOptions.join(', ')}` });
    } else {
      const allowed = new Set(targetOptions);
      const extras = sourceOptions.filter((o) => !allowed.has(o));
      if (extras.length > 0) issues.push({ path, expected, message: `Options not in target: ${extras.join(', ')}` });
    }
    return; // the options rule covers the enum a select column also carries
  }
  if (to.enum === undefined) return;
  const toValues = to.enum.filter((v) => v !== null);
  if (from.enum === undefined) {
    issues.push({ path, expected, message: `Any value, but the target allows only: ${display(toValues)}` });
    return;
  }
  const allowed = new Set(toValues.map(valueKey));
  const extras = from.enum.filter((v) => v !== null && !allowed.has(valueKey(v)));
  if (extras.length > 0) issues.push({ path, expected, message: `Values not in target: ${display(extras)}` });
}

/** Rule 3c: link target table and status workflow. */
function checkTargets(from: TypeSchema, to: TypeSchema, path: string, issues: TypeIssue[]): void {
  if (to['x-wb-table'] !== undefined && from['x-wb-table'] !== to['x-wb-table']) {
    issues.push({ path, expected: typeLabel(to), message: 'Links to another table' });
  }
  if (to['x-wb-workflow'] !== undefined && from['x-wb-workflow'] !== to['x-wb-workflow']) {
    issues.push({ path, expected: typeLabel(to), message: 'Belongs to another workflow' });
  }
}

/** The format `validate` actually enforces: the explicit one, else the one implied by the x-wb-type. */
function effectiveFormat(schema: TypeSchema): TypeSchema['format'] {
  return schema.format ?? IMPLIED_FORMAT[schema['x-wb-type']];
}

/** `a` is a whole multiple of `b` (tolerant of binary fractions such as 0.1 / 0.01). */
function isMultipleOf(a: number, b: number): boolean {
  const r = a / b;
  const k = Math.round(r);
  return k >= 1 && Math.abs(r - k) <= 1e-9 * Math.max(1, Math.abs(r));
}

/** Rule 3f (opts.constraints === 'check'): `from` must be at least as tight as `to`; a missing source bound is looser. */
function checkConstraints(from: TypeSchema, to: TypeSchema, path: string, issues: TypeIssue[]): void {
  const expected = typeLabel(to);
  const push = (message: string) => issues.push({ path, expected, message });
  if (to.minLength !== undefined && !(from.minLength !== undefined && from.minLength >= to.minLength)) push(`Allows shorter values than ${to.minLength}`);
  if (to.maxLength !== undefined && !(from.maxLength !== undefined && from.maxLength <= to.maxLength)) push(`Allows longer values than ${to.maxLength}`);
  if (to.minimum !== undefined && !(from.minimum !== undefined && from.minimum >= to.minimum)) push(`Allows values below ${to.minimum}`);
  if (to.maximum !== undefined && !(from.maximum !== undefined && from.maximum <= to.maximum)) push(`Allows values above ${to.maximum}`);
  if (to.multipleOf !== undefined && !(from.multipleOf !== undefined && isMultipleOf(from.multipleOf, to.multipleOf))) {
    push(`Allows values that are not multiples of ${to.multipleOf}`);
  }
  if (to.pattern !== undefined && from.pattern !== to.pattern) push('Pattern differs from the target');
  const toFormat = effectiveFormat(to);
  if (toFormat !== undefined && effectiveFormat(from) !== toFormat) push(`Expected format ${toFormat}`);
}

/** Rule 3e: object properties, in `to.properties` order, then unknown source keys when `to` is closed. */
function checkProperties(from: TypeSchema, to: TypeSchema, path: string, opts: Required<AssignableOptions>, issues: TypeIssue[]): void {
  const toProps = to.properties ?? {};
  const fromProps = from.properties ?? {};
  const toRequired = new Set(to.required ?? []);
  const fromRequired = new Set(from.required ?? []);
  for (const [key, toProp] of Object.entries(toProps)) {
    const childPath = joinPath(path, key);
    const fromProp = Object.hasOwn(fromProps, key) ? fromProps[key] : undefined;
    if (fromProp === undefined) {
      if (toRequired.has(key)) issues.push({ path: childPath, expected: typeLabel(toProp), message: 'Missing required field' });
      continue;
    }
    if (toRequired.has(key) && !fromRequired.has(key)) {
      issues.push({ path: childPath, expected: typeLabel(toProp), message: 'May be missing, but the target requires it' });
    }
    walk(fromProp, toProp, childPath, opts, issues);
  }
  if (to.additionalProperties === false) {
    for (const key of Object.keys(fromProps)) {
      if (!Object.hasOwn(toProps, key)) issues.push({ path: joinPath(path, key), expected: 'never', message: 'Unknown field' });
    }
  }
}

function walk(from: TypeSchema, to: TypeSchema, path: string, opts: Required<AssignableOptions>, issues: TypeIssue[], ctx: WalkContext = {}): void {
  // Rule 1: nullability. Reported, then checking continues on the non-null part.
  if (isNullable(from) && !isNullable(to)) {
    issues.push({ path, expected: typeLabel(to), message: 'May be empty, but the target is required' });
  }
  // Rule 2: kind compatibility. A mismatch stops descent for this node.
  if (!kindsCompatible(from, to)) {
    issues.push({ path, expected: typeLabel(to), message: kindMismatchMessage(from, to) });
    return;
  }
  // Rule 2b: link read/write shape (human decision, 2026-09-28). Both sides are `link`, but one is a LinkRef object
  // and the other a plain id string: a shape mismatch, reported and stopping descent like a kind mismatch (an id
  // string has no `properties` to recurse into, and a LinkRef isn't itself a scalar id).
  if (from['x-wb-type'] === 'link' && to['x-wb-type'] === 'link') {
    const fromRef = isLinkRef(from);
    const toRef = isLinkRef(to);
    if (fromRef !== toRef) {
      const message = fromRef ? 'Expected a link id, got a link reference' : 'Expected a link reference, got a link id';
      issues.push({ path, expected: typeLabel(to), message });
      return;
    }
  }
  // Rule 3: refinements after a kind match. Node-level checks first, then children.
  checkValues(from, to, path, ctx, issues);
  checkTargets(from, to, path, issues);
  if (opts.constraints === 'check') checkConstraints(from, to, path, issues);
  // Items as validate reads them (a multi_select or file without `items` implies select / FileRef items).
  const fromItems = impliedItems(from);
  const toItems = impliedItems(to);
  if (fromItems && toItems) {
    // Options of an option list were checked at the list level (from the items or the node); don't re-report per item.
    const optionsChecked = isOptionKind(to) && optionsOf(to) !== undefined;
    walk(fromItems, toItems, `${path}[]`, opts, issues, { optionsChecked });
  }
  if (to.properties) checkProperties(from, to, path, opts, issues);
}

/** Design-time check that values of `from` fit `to`; collects every issue. `ok` is true exactly when there are none. */
export function isAssignable(from: TypeSchema, to: TypeSchema, opts: AssignableOptions = {}): { ok: boolean; issues: TypeIssue[] } {
  const issues: TypeIssue[] = [];
  walk(from, to, '', { constraints: opts.constraints ?? 'ignore' }, issues);
  return { ok: issues.length === 0, issues };
}
