import { MaskSpecSchema, type AccessLevel, type CalcSpec, type ColumnAccessLevel, type ColumnType, type MaskSpec } from '@wb/types';

/**
 * THE fail-closed column rule (the only copy): the reader's level on `key`, where a key missing from the access map is
 * 'hidden'. Own keys only, so a column keyed `constructor`, `toString` or `__proto__` never reads Object.prototype.
 */
export const levelOf = (columns: Record<string, AccessLevel>, key: string): AccessLevel | 'hidden' => (Object.hasOwn(columns, key) ? columns[key]! : 'hidden');
export const isHidden = (columns: Record<string, AccessLevel>, key: string): boolean => levelOf(columns, key) === 'hidden';
export const isVisible = (columns: Record<string, AccessLevel>, key: string): boolean => levelOf(columns, key) !== 'hidden';

/**
 * THE rank table (the only copy; CE-A3): `hidden < masked < read < edit`. `masked` appears only in stored `column_access`
 * rows and inside the one resolver; `EffectiveAccess.columns` never holds it (a masked column reads `hidden` there).
 */
export const COLUMN_LEVEL_RANK: Record<ColumnAccessLevel, number> = { hidden: 0, masked: 1, read: 2, edit: 3 };
const RANK = COLUMN_LEVEL_RANK;

/** A stored level as the resolver may use it: anything this build does not know (a future level, a corrupt row) is `hidden`. */
export const knownLevel = (raw: unknown): ColumnAccessLevel => (typeof raw === 'string' && Object.hasOwn(COLUMN_LEVEL_RANK, raw) ? (raw as ColumnAccessLevel) : 'hidden');

/** Column types a mask can render (design ce-a3-masking.md §3); `masked` on any other column resolves `hidden`. */
export const MASKABLE_TYPES: ReadonlySet<ColumnType> = new Set<ColumnType>(['text', 'long_text', 'email', 'url', 'phone', 'number', 'currency', 'sensitive']);

/** A column a mask can render: a maskable type that is not a calculated column (the one rule row reads and the export share). */
export const canRenderMask = (col: { type: ColumnType; calc?: unknown }): boolean => MASKABLE_TYPES.has(col.type) && !col.calc;

/**
 * A state lock only ever lowers: the result is the lower of the two ranks, so a `read` lock never raises `masked` to
 * `read`, and a `hidden` lock hides a masked column.
 */
export const lowerByLock = (level: ColumnAccessLevel, lock: 'read' | 'hidden'): ColumnAccessLevel => (RANK[lock] < RANK[level] ? lock : level);

/**
 * A stored mask format as the renderer may use it: anything `MaskSpecSchema` does not accept (an extra key, `n: 99`, a
 * future kind) is the strictest format, `full`, so a malformed row can never reveal more characters than the schema allows.
 */
export const parseMaskSpec = (raw: unknown): MaskSpec => {
  const r = MaskSpecSchema.safeParse(raw);
  return r.success ? r.data : { kind: 'full' };
};

/** `maskedColumns` after the row's state locks: a column a `hidden` lock hides shows no mask (a `read` lock leaves it, `lowerByLock`). */
export function maskedColumnsAfterLocks(masked: Record<string, MaskSpec>, locks: Record<string, 'read' | 'hidden'>): Record<string, MaskSpec> {
  return Object.fromEntries(Object.entries(masked).filter(([k]) => !Object.hasOwn(locks, k) || lowerByLock('masked', locks[k]!) === 'masked'));
}

/** A column as `calcCapped` sees it. `reads` are the columns its calculation reads beyond the explicit mapping (auto-bound inputs). */
export interface CalcCapColumn {
  key: string;
  calc: CalcSpec | null;
  calcHiddenOverride: boolean;
  reads?: ReadonlySet<string>;
  /** The read set (`calcReadSet`) the override was granted for; null/absent with an override = a legacy grant, never effective. */
  overrideReads?: ReadonlySet<string> | null;
}

/**
 * Whether the override lifts the cap NOW: it was granted for one read set and only holds while the column reads exactly
 * that (a new rule version binding another column, or a changed mapping, brings the cap back; fail closed without a record).
 */
export function overrideEffective(c: CalcCapColumn): boolean {
  if (!c.calcHiddenOverride || !c.calc || !c.overrideReads) return false;
  const now = calcReadSet(c.calc, c.reads);
  return now.size === c.overrideReads.size && [...now].every((k) => c.overrideReads!.has(k));
}

/**
 * CE-A3: does `c` read, directly or through other calculated columns (their overrides ignored: the walk follows every
 * calc), a column some role sees masked? An override on such a column would be an unmask bypass (no reason, no rate limit,
 * no `unmask_data`), so it is not effective while this holds. A key reached twice is walked once, so loops end.
 */
export function readsMasked(c: CalcCapColumn, byKey: ReadonlyMap<string, CalcCapColumn>, masked: ReadonlySet<string>): boolean {
  if (masked.size === 0 || !c.calc) return false;
  const seen = new Set<string>([c.key]);
  const stack = [...calcReadSet(c.calc, c.reads)];
  while (stack.length > 0) {
    const k = stack.pop()!;
    if (masked.has(k)) return true;
    if (seen.has(k)) continue;
    seen.add(k);
    const dep = byKey.get(k);
    if (dep?.calc) stack.push(...calcReadSet(dep.calc, dep.reads));
  }
  return false;
}

/** The columns a calc reads: its explicit mapping, its `asOf` column and `extra` (same-name auto-bound inputs, see `TableMeta.calcReads`). */
export function calcReadSet(calc: CalcSpec, extra?: ReadonlySet<string>): Set<string> {
  const out = new Set<string>(extra ?? []);
  for (const src of Object.values(calc.inputs ?? {})) if ('column' in src) out.add(src.column);
  if (calc.asOf) out.add(calc.asOf.column);
  return out;
}

/**
 * Calculated columns inherit their inputs' access (Track R Task 51), fail closed: a calc column's level is the most
 * restrictive of its own level and the level of every column it reads, transitively through other calc columns, so a
 * value computed from a hidden column is never readable by someone who cannot read the input. A read of a column
 * missing from `levels` (deleted) is hidden. `calcHiddenOverride` (set by a table manager, audited) lifts the cap while the column still reads what it read when granted (`overrideEffective`): the
 * column keeps its own level and its inputs no longer reach whoever reads it. Loops are walked once (the closure is a
 * set), so they cannot hang. Pure: returns a new map.
 */
export function calcCapped(levels: Record<string, AccessLevel>, columns: readonly CalcCapColumn[], maskedAnywhere: ReadonlySet<string>): Record<string, AccessLevel> {
  const out: Record<string, AccessLevel> = { ...levels };
  const byKey = new Map(columns.map((c) => [c.key, c]));
  // an override never lifts the cap off a calc that reads a column masked for any role (CE-A3, design §3)
  const lifts = (c: CalcCapColumn): boolean => overrideEffective(c) && !readsMasked(c, byKey, maskedAnywhere);
  for (const c of columns) {
    if (!c.calc || lifts(c) || !Object.hasOwn(levels, c.key)) continue;
    let worst: AccessLevel = levels[c.key]!;
    const seen = new Set<string>([c.key]);
    const stack = [...calcReadSet(c.calc, c.reads)];
    while (stack.length > 0 && worst !== 'hidden') {
      const k = stack.pop()!;
      if (seen.has(k)) continue;
      seen.add(k);
      const l = levelOf(levels, k);
      if (l === 'hidden' || RANK[l] < RANK[worst]) worst = l === 'hidden' ? 'hidden' : l;
      const dep = byKey.get(k);
      if (dep?.calc && !lifts(dep)) stack.push(...calcReadSet(dep.calc, dep.reads));
    }
    out[c.key] = worst;
  }
  return out;
}

/** A level as a number, for comparing two (hidden < read < edit). */
const levelRank = (l: AccessLevel | 'hidden'): number => RANK[l];

/**
 * (Track R Task 51 re-review) Every (role set, column) whose level is HIGHER after a calc change than before. `before` and
 * `after` hold, per role SET (key = the sorted roles joined), the effective level of every column of the table; a key or set missing from a map is
 * hidden (fail closed). The keys of the maps are role SETS (the access resolver takes a user's max over all their roles before the cap, and the cap of a union is not the union of the caps, so single roles are not enough). Pure.
 */
export function raisedLevels(before: ReadonlyMap<string, Record<string, AccessLevel>>, after: ReadonlyMap<string, Record<string, AccessLevel>>): { role: string; key: string }[] {
  const out: { role: string; key: string }[] = [];
  for (const [role, now] of after) {
    const was = before.get(role) ?? {};
    for (const key of Object.keys(now)) if (levelRank(levelOf(was, key)) < levelRank(levelOf(now, key))) out.push({ role, key });
  }
  return out;
}
