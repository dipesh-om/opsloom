import { type CellValue, MASK_PLACEHOLDER, type RowCheck, type TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { previousReadsOf } from '../../rows/check-previous';
import type { CalcStepPort } from '../../rows/ports';

// Track R Task 54 (spec 2026-09-30-rules-engine-design.md §7.1.4): what a dry run shows of the target's calculated columns and
// row checks. It runs the same calc step and checks as a write does, on the mapped row, and writes nothing.

interface PreviewCheck {
  key: string;
  ok: boolean;
  severity: 'block' | 'warn';
  message: string;
}

/** The values as a preview shows them and feeds them to the calc step: a sensitive column's value is the mask, never the plain text (SP-CB-01). */
export function maskSensitiveValues<T>(table: TableMeta, values: Record<string, T>): Record<string, T | string> {
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, table.columnsByKey.get(k)?.type === 'sensitive' && v !== null && v !== undefined ? MASK_PLACEHOLDER : v]));
}

export interface PreviewCalc {
  calc: Record<string, unknown>;
  checks: PreviewCheck[];
  /** record errors a real run would give: a mapping onto a calculated column (the writer refuses it, `column_calculated`) */
  errors: Record<string, string>;
}

/**
 * Every column a check names, maps an input from, or (as the evaluator reads them) auto-binds by name: `reads` is what the
 * calc step reported for the check when it ran (passing or failing). Without it the check is read as touching every column
 * (fail closed: it is shown only when nothing is hidden).
 */
function checkColumns(check: RowCheck, reads: readonly string[] | undefined, all: Iterable<string>): string[] {
  const mapped = Object.values(check.inputs ?? {}).flatMap((src) => (src !== null && typeof src === 'object' ? ('column' in src ? [src.column] : 'previous' in src ? [src.previous] : []) : []));
  return [...check.columns, ...mapped, ...(reads ?? all)];
}

/**
 * The calculated values and check results of one mapped row, as a write of it would give them. `hidden` are the column keys
 * the caller cannot see: their calculated values leave `calc`, and a check that names or reads one is left out (its pass or
 * fail would say something about it). A table with neither calculated columns nor checks, or no calc step bound, shows `{}` and `[]`.
 */
export async function previewCalc(
  step: CalcStepPort | null,
  tx: Transaction<DB>,
  table: TableMeta,
  mapped: Record<string, CellValue>,
  ctx: TenantContext,
  hidden: ReadonlySet<string>,
  upsertKey: boolean,
  now: Date = new Date(),
): Promise<PreviewCalc> {
  const calcKeys = [...table.columnsByKey.values()].filter((c) => c.calc !== null && c.deletedAt === null && !c.isSystem).map((c) => c.key);
  const checks = table.table.checks;
  if (step === null || (calcKeys.length === 0 && checks.length === 0)) return { calc: {}, checks: [], errors: {} };
  const createdAt = now.toISOString();
  // an insert computes every calculated column; a calculated key in `mapped` (a mapping onto one) is not an input, and the
  // writer refuses a non-empty value there (an insert has nothing stored to equal), so a real run fails the record
  const errors: Record<string, string> = {};
  for (const k of calcKeys) if (mapped[k] !== undefined && mapped[k] !== null) errors[k] = `Column '${k}' is calculated and cannot be written`;
  const given = Object.fromEntries(Object.entries(mapped).filter(([k]) => !calcKeys.includes(k))) as Record<string, CellValue>;
  // as on an insert the writer fills a column's default for every unmapped one (row-values.ts)
  const values: Record<string, CellValue> = { ...given };
  for (const c of table.columnsByKey.values()) {
    if (c.isSystem || c.calc !== null || c.deletedAt !== null || Object.hasOwn(given, c.key)) continue;
    if (c.defaultValue !== null && c.defaultValue !== undefined) values[c.key] = c.defaultValue as CellValue;
  }
  const out = await step.run(tx, table, { values, createdAt, issues: [] }, new Set(Object.keys(values)), ctx, { all: true });
  const cells: Record<string, unknown> = Object.fromEntries(calcKeys.map((k) => [k, out.cells[k] ?? null]));
  const failed = new Set<string>();
  let reads: Record<string, readonly string[]> | undefined;
  let skipped: ReadonlySet<string> = new Set();
  if (checks.length > 0) {
    const row = { values: { ...values, ...(cells as Record<string, CellValue>) }, createdAt };
    // A sync without an upsert key always inserts, so a check that reads `previous` is evaluated with it empty (exact). With a key a record
    // may update a stored row; looking the match up here would evaluate stored rows for a previewer who may lack view or column access, so
    // those checks are left out (the step still reports what they read, so the hidden-column filter below applies to them).
    const skip = upsertKey ? previousReadsOf(checks) : new Map<string, ReadonlySet<string>>();
    const res = await step.checks(tx, table, row, ctx, new Set(skip.keys()));
    for (const i of res.issues) failed.add(i.key);
    reads = res.reads;
    skipped = new Set(skip.keys());
  }
  return {
    calc: Object.fromEntries(Object.entries(cells).filter(([k]) => !hidden.has(k))),
    checks: checks.filter((c) => !skipped.has(c.key) && checkColumns(c, reads?.[c.key], [...table.columnsByKey.keys()]).every((k) => !hidden.has(k))).map((c) => ({ key: c.key, ok: !failed.has(c.key), severity: c.severity, message: c.message })),
    errors: Object.fromEntries(Object.entries(errors).filter(([k]) => !hidden.has(k))),
  };
}
