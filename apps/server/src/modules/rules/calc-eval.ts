// Pure helpers shared by impact, Explain and Compare (Track R Tasks 27-29): how a calculated column reads its inputs and
// its date from a row, how a stored value is compared with a computed one, and the suggested cause of a difference.
import { columnRuleType, Dec, type RuleVersionLike } from '@wb/logic';
import { type CalcSpec, type CellValue, type ColumnDTO, type ColumnType, type RuleInputDecl, type RowCheckInputMapping, type RuleType, validateCell } from '@wb/types';
import { CURRENCY_MAX_ABS, CURRENCY_SCALE } from '../rows/row-values';
import { todayIn } from './dto';
import { valuesEqual } from './tests-runner';

type Values = Record<string, unknown>;

export interface MappedInputs {
  /** The inputs to run with: only values the reader may see; an empty cell is left out. */
  inputs: Record<string, unknown>;
  /** Inputs mapped to a column the reader cannot see (they run as missing). */
  hidden: { name: string; column: string; required: boolean }[];
  /** Inputs with no usable source (no mapping, an unknown column, or a source a table does not take). */
  unmapped: { name: string; required: boolean }[];
}

/**
 * Maps a rule's declared inputs to a row. An explicit mapping wins; an input without one is mapped by name to the
 * column of the same key (spec §7.1.1). A table takes only `{column}` and `{const}` sources (`TABLE_INPUT_SOURCES`); a row
 * check also `{previous}`, the value the column had before this write (`previous`, null on an insert; an empty value is
 * left out like an empty column; a `previous` source is never auto-mapped by name).
 * `hiddenKeys` are the columns the reader cannot see, `columnKeys` every live column of the table.
 */
export function mapCalcInputs(
  decls: Record<string, Pick<RuleInputDecl, 'required'>>,
  mapping: RowCheckInputMapping | null | undefined,
  values: Values,
  columnKeys: ReadonlySet<string>,
  hiddenKeys: ReadonlySet<string>,
  previous?: Values | null,
): MappedInputs {
  const out: MappedInputs = { inputs: {}, hidden: [], unmapped: [] };
  for (const [name, decl] of Object.entries(decls)) {
    const explicit = mapping && Object.hasOwn(mapping, name) ? mapping[name] : undefined;
    const src = explicit ?? (columnKeys.has(name) ? { column: name } : undefined);
    if (src && 'const' in src) {
      out.inputs[name] = src.const;
    } else if (src && 'column' in src && !('link' in src)) {
      if (hiddenKeys.has(src.column)) out.hidden.push({ name, column: src.column, required: decl.required });
      else if (!columnKeys.has(src.column)) out.unmapped.push({ name, required: decl.required });
      else {
        const v = values[src.column];
        if (v !== null && v !== undefined) out.inputs[name] = v;
      }
    } else if (src && 'previous' in src) {
      if (hiddenKeys.has(src.previous)) out.hidden.push({ name, column: src.previous, required: decl.required });
      else if (!columnKeys.has(src.previous)) out.unmapped.push({ name, required: decl.required });
      else {
        const v = previous?.[src.previous];
        if (v !== null && v !== undefined) out.inputs[name] = v;
      }
    } else {
      out.unmapped.push({ name, required: decl.required });
    }
  }
  return out;
}

/**
 * Every column a calc can read through `mapCalcInputs` for any of `declSets` (the declared inputs of each version that
 * may run): the explicit mapping's columns, and each declared input without a mapping whose name is a column. `null`
 * when the mapping has a source a table does not take (callers fail closed).
 */
export function inputColumnsOf(
  mapping: RowCheckInputMapping | null | undefined,
  declSets: readonly Record<string, unknown>[],
  columnKeys: ReadonlySet<string>,
): Set<string> | null {
  const out = new Set<string>();
  for (const src of Object.values(mapping ?? {})) {
    if ('const' in src) continue;
    // `previous` is learnt BEFORE the null: a null makes `checkReads` fall back to an empty read set (fails open)
    if ('previous' in src) {
      out.add(src.previous);
      continue;
    }
    if (!('column' in src) || 'link' in src) return null;
    out.add(src.column);
  }
  for (const decls of declSets) {
    for (const name of Object.keys(decls)) {
      if (mapping && Object.hasOwn(mapping, name)) continue;
      if (columnKeys.has(name)) out.add(name);
    }
  }
  return out;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The date a row is evaluated on: the value of the `asOf` column (a datetime becomes a date in the workspace zone), or
 * the date of `createdAt` when the calc has none. Null when the column is empty or not a date.
 */
export function rowAsOf(asOf: CalcSpec['asOf'], values: Values, createdAt: string, tz: string | null): string | null {
  if (asOf === null) return inZone(createdAt, tz);
  const v = values[asOf.column];
  if (typeof v !== 'string') return null;
  return DATE_RE.test(v) ? v : inZone(v, tz);
}

function inZone(iso: string, tz: string | null): string | null {
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? null : todayIn(tz, t);
}

/** Is a rule output of this type a number (summed, differenced) rather than a value that moves between others? */
export const isNumericOutput = (t: RuleType): boolean => t === 'number' || t === 'currency';

/**
 * An inline `expression` calc as an unnamed expression rule (spec §7.1.1): its inputs are the mapped names, typed from
 * the columns they read; the output is typed from the calculated column.
 */
export function inlineExpressionVersion(
  calc: Omit<CalcSpec, 'inputs'> & { inputs: RowCheckInputMapping },
  columnType: ColumnType,
  typeOfColumn: (key: string) => ColumnType | undefined,
): RuleVersionLike {
  const concrete = (t: RuleType | 'any'): RuleType => (t === 'any' ? 'text' : t);
  const inputs: Record<string, RuleInputDecl> = {};
  for (const [name, src] of Object.entries(calc.inputs)) {
    const key = 'column' in src ? src.column : 'previous' in src ? src.previous : undefined;
    const col = key !== undefined ? typeOfColumn(key) : undefined;
    inputs[name] = { type: col ? concrete(columnRuleType(col)) : 'text', required: false };
  }
  return {
    key: null,
    versionNo: null,
    definition: { kind: 'expression', inputs, params: {}, body: calc.expression, output: { type: concrete(columnRuleType(columnType)) }, tests: [] } as RuleVersionLike['definition'],
  };
}

/** Do a stored and a computed value mean the same? Numbers compare as decimals; empty equals empty. */
export function sameValue(a: unknown, b: unknown): boolean {
  const da = asDec(a);
  const db = asDec(b);
  if (da && db) return da.eq(db);
  return valuesEqual(a, b);
}

/** `v` as a decimal when it is a JSON number, else null (text that looks like a number stays text: "007" is not 7). */
export const asDec = (v: unknown): Dec | null => (typeof v === 'number' ? Dec.tryFrom(v) : null);

/** Rounds a decimal-looking value to `places` (half away from zero, `Dec.round`); anything else is unchanged. */
export function roundedTo(v: unknown, places: number | null): unknown {
  const d = asDec(v);
  return d && places !== null ? d.round(places).toNumber() : v;
}

/**
 * The decimal places a calculated number or currency column keeps: the same precision a written value is validated
 * against (`rules.precision`, else `options.precision`, else 2 for a currency), 0 under `rules.integer`, and never more
 * than a currency stores. Null when the column keeps its places as they are (and for other types).
 */
export function calcPlaces(col: Pick<ColumnDTO, 'type' | 'options' | 'rules'>): number | null {
  if (col.type !== 'number' && col.type !== 'currency') return null;
  if (col.rules?.integer) return 0;
  const p = col.rules?.precision ?? col.options?.precision ?? (col.type === 'currency' ? CURRENCY_SCALE : null);
  return p !== null && col.type === 'currency' ? Math.min(p, CURRENCY_SCALE) : p;
}

/**
 * A computed value as the column would store it: rounded once to the column's places, then checked the way a written
 * cell is (`validateCell`: min, max, type; the currency magnitude bound). A value that does not fit is refused with a
 * message that does not repeat it.
 */
export function fitToColumn(col: ColumnDTO, value: unknown): { ok: true; value: CellValue } | { ok: false; message: string } {
  const no = { ok: false as const, message: 'The calculated value does not fit this column' };
  if (value === null || value === undefined) return { ok: true, value: null };
  const rounded = roundedTo(value, calcPlaces(col));
  if (col.type === 'currency' && typeof rounded === 'number' && Math.abs(rounded) >= CURRENCY_MAX_ABS) return no;
  const r = validateCell({ ...col, required: false }, rounded);
  return r.ok ? { ok: true, value: r.value } : no;
}

export type SuggestedCause = 'rounding' | 'sign' | 'input missing' | 'rule version';

/**
 * The first cause that fits a difference (spec §12.7): a gap of at most 0.01 is "rounding"; a computed value that is the
 * stored one with the other sign is "sign"; a required input that is empty is "input missing"; another version of the
 * rule giving the stored value is "rule version". `otherVersionMatches` is asked last, only when needed.
 */
export async function classifyCause(args: {
  stored: unknown;
  computed: unknown;
  requiredInputMissing: boolean;
  otherVersionMatches: () => Promise<boolean>;
}): Promise<SuggestedCause | null> {
  const s = asDec(args.stored);
  const c = asDec(args.computed);
  if (s && c) {
    const gap = c.sub(s).abs();
    if (gap.cmp(Dec.from('0.01')) <= 0) return 'rounding';
    if (!c.eq(Dec.ZERO) && c.eq(s.neg())) return 'sign';
  }
  if (args.requiredInputMissing) return 'input missing';
  return (await args.otherVersionMatches()) ? 'rule version' : null;
}
