import type { PackageModel, TableFile } from './model.ts';

/** The level of one role on one column (`hidden < masked < read < edit`), as the server resolves it for a user who holds only that role. */
export type AccessLevelName = 'hidden' | 'masked' | 'read' | 'edit';
type Column = TableFile['columns'][number];

const RANK: Record<AccessLevelName, number> = { hidden: 0, masked: 1, read: 2, edit: 3 };
/** Column types a mask can render (the server's `MASKABLE_TYPES`; a mask on any other column resolves hidden). */
const MASKABLE = new Set<string>(['text', 'long_text', 'email', 'url', 'phone', 'number', 'currency']);

/** `role|table|column`: keys never hold `|`, so the key is unambiguous. */
export const accessKey = (role: string, table: string, column: string): string => `${role}|${table}|${column}`;

const lower = (a: AccessLevelName, b: AccessLevelName): AccessLevelName => (RANK[b] < RANK[a] ? b : a);

/** The columns a calculation reads (its `column` inputs and `asOf`), the package-side `calcReadSet`. */
function calcReads(c: Column): string[] {
  if (!c.calc) return [];
  const out = Object.values(c.calc.inputs ?? {}).flatMap((src) => ('column' in src ? [src.column] : []));
  if (c.calc.asOf) out.push(c.calc.asOf.column);
  return out;
}

/** Table actions a role holds on a table: its own table grant, else its module grant (the whole grant, never merged), else none. */
function actionsOf(m: PackageModel, tableKey: string, role: string): ReadonlySet<string> {
  const bundle = m.tables[tableKey]!;
  const own = bundle.access.grants.filter((g) => g.role === role);
  // duplicate grants for one role are a lint error; keep what every one of them allows (fail closed)
  if (own.length > 0) return own.map((g) => new Set<string>(g.actions)).reduce((a, b) => new Set([...a].filter((x) => b.has(x))));
  return new Set(m.roles[role]?.moduleAccess?.find((x) => x.module === bundle.table.module)?.actions ?? []);
}

/**
 * Per role, table and column the level that role has, using the same rules as the server (`access/levels.ts`, one role at a time):
 * an explicit column row wins, else `edit` when the role may edit, `read` when it may view, else hidden; status columns are capped at
 * `read`; `masked` on a column that cannot be masked is hidden; no `view` action hides everything; a calculated column is never more
 * visible than the columns it reads, transitively (a masked read counts as hidden). Duplicate explicit rows keep the lowest level.
 * A calculated column's `calcHiddenOverride` is honoured when it reads no masked column; the server also needs the read set recorded
 * at grant time, which the package does not carry, so this assumes it is current. Row-level scopes, state locks and the
 * auto-bound inputs of a rule are runtime facts and are not part of the matrix. A column that is not listed is absent (hidden).
 */
export function accessMatrix(m: PackageModel): Map<string, AccessLevelName> {
  const out = new Map<string, AccessLevelName>();
  const roles = new Set<string>(Object.keys(m.roles));
  for (const b of Object.values(m.tables)) {
    for (const g of b.access.grants) roles.add(g.role);
    for (const c of b.access.columns) roles.add(c.role);
  }
  for (const [tableKey, b] of Object.entries(m.tables)) {
    const cols = b.table.columns;
    const byKey = new Map(cols.map((c) => [c.key, c]));
    const explicit = new Map<string, AccessLevelName>();
    const maskedAnywhere = new Set<string>();
    for (const e of b.access.columns) {
      const k = `${e.role}|${e.column}`;
      const was = explicit.get(k);
      explicit.set(k, was === undefined ? e.level : lower(was, e.level));
      if (e.level === 'masked') maskedAnywhere.add(e.column);
    }
    for (const role of roles) {
      const actions = actionsOf(m, tableKey, role);
      const base: Record<string, AccessLevelName> = Object.create(null);
      for (const c of cols) {
        if (!actions.has('view')) {
          base[c.key] = 'hidden';
          continue;
        }
        let l: AccessLevelName = explicit.get(`${role}|${c.key}`) ?? (actions.has('edit') ? 'edit' : 'read');
        if (c.type === 'status' && l === 'edit') l = 'read';
        if (l === 'masked' && !(MASKABLE.has(c.type) && !c.calc)) l = 'hidden';
        base[c.key] = l;
      }
      // the cap sees a masked column as hidden, as the resolver's `EffectiveAccess.columns` does
      const visible = (k: string): AccessLevelName => (base[k] === undefined || base[k] === 'masked' ? 'hidden' : base[k]);
      const readsMasked = (c: Column): boolean => {
        const seen = new Set<string>([c.key]);
        const stack = calcReads(c);
        while (stack.length > 0) {
          const k = stack.pop()!;
          if (maskedAnywhere.has(k)) return true;
          if (seen.has(k)) continue;
          seen.add(k);
          const dep = byKey.get(k);
          if (dep?.calc) stack.push(...calcReads(dep));
        }
        return false;
      };
      const lifts = (c: Column): boolean => c.calcHiddenOverride === true && !readsMasked(c);
      for (const c of cols) {
        let level = base[c.key]!;
        if (c.calc && !lifts(c) && level !== 'hidden') {
          let worst: AccessLevelName = visible(c.key);
          const seen = new Set<string>([c.key]);
          const stack = calcReads(c);
          while (stack.length > 0 && worst !== 'hidden') {
            const k = stack.pop()!;
            if (seen.has(k)) continue;
            seen.add(k);
            worst = lower(worst, visible(k));
            const dep = byKey.get(k);
            if (dep?.calc && !lifts(dep)) stack.push(...calcReads(dep));
          }
          level = worst;
        }
        out.set(accessKey(role, tableKey, c.key), level);
      }
    }
  }
  return out;
}

export interface AccessChange {
  role: string;
  table: string;
  column: string;
  from: AccessLevelName;
  to: AccessLevelName;
}

const split = (key: string): [string, string, string] => key.split('|') as [string, string, string];

/** Every role/table/column whose level differs between `a` (current) and `b` (desired); an absent entry counts as hidden. Sorted by role, table, column. */
export function diffAccess(a: PackageModel, b: PackageModel): AccessChange[] {
  const ma = accessMatrix(a);
  const mb = accessMatrix(b);
  const out: AccessChange[] = [];
  for (const key of new Set([...ma.keys(), ...mb.keys()])) {
    const from = ma.get(key) ?? 'hidden';
    const to = mb.get(key) ?? 'hidden';
    if (from === to) continue;
    const [role, table, column] = split(key);
    out.push({ role, table, column, from, to });
  }
  const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
  return out.sort((x, y) => cmp(x.role, y.role) || cmp(x.table, y.table) || cmp(x.column, y.column));
}

/** The role/table/column triples where a role holding `unmask_data` sees the column masked, so it may reveal the value. */
export function unmaskMatrix(m: PackageModel): Set<string> {
  const out = new Set<string>();
  for (const [key, level] of accessMatrix(m)) {
    if (level !== 'masked') continue;
    const [role] = split(key);
    if (m.roles[role]?.permissions.includes('unmask_data')) out.add(key);
  }
  return out;
}

export interface UnmaskChange {
  role: string;
  table: string;
  column: string;
}

/** Who gains or loses the ability to reveal a masked value between `a` (current) and `b` (desired). Sorted like `diffAccess`. */
export function diffUnmask(a: PackageModel, b: PackageModel): { gained: UnmaskChange[]; lost: UnmaskChange[] } {
  const ua = unmaskMatrix(a);
  const ub = unmaskMatrix(b);
  const list = (from: Set<string>, not: Set<string>): UnmaskChange[] =>
    [...from].filter((k) => !not.has(k)).sort().map((k) => {
      const [role, table, column] = split(k);
      return { role, table, column };
    });
  return { gained: list(ub, ua), lost: list(ua, ub) };
}
