import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { PackageFiles } from '../model.ts';

const ROOT = join(import.meta.dirname, 'pkg');

/** The fixture package as a path -> text map (paths relative to the package root, `/` separated). */
export function loadFixture(): PackageFiles {
  const files: PackageFiles = new Map();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else files.set(relative(ROOT, p).split(sep).join('/'), readFileSync(p, 'utf8'));
    }
  };
  walk(ROOT);
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * The fixture leaves out the two uses of the rule `late_fee` that an apply cannot create yet: `car_handovers.late_fee` is a plain currency column (an apply
 * makes columns before it publishes the rules, so a column that calculates from a rule of the same package is refused) and `receive` has no transform (the
 * engine takes a transform over a rule that gives a record, and `late_fee` gives a currency). Tests of the format that need the uses put them back with this.
 */
export function withLateFeeUses<M extends { tables: Record<string, { table: { columns: { key: string; calc?: unknown }[] } }>; workflows: Record<string, { transitions: Record<string, { transforms?: unknown[] }> }> }>(model: M): M {
  const col = model.tables['car_handovers']!.table.columns.find((c) => c.key === 'late_fee')!;
  col.calc = { asOf: null, inputs: { daily_fee: { const: 500 }, days_late: { column: 'days_late' } }, pin: null, rule: 'late_fee' };
  model.workflows['car_handover']!.transitions['receive']!.transforms = [
    { inputs: { daily_fee: { const: 500 }, days_late: { column: 'days_late' } }, key: 'fee', map: { fee: { column: 'late_fee' } }, pin: null, rule: 'late_fee' },
  ];
  return model;
}

/**
 * A variant of the fixture: the inflow `crm_leads` reads a REST source and links its credential to the named secret `CRM_KEY` (the default fixture reads a csv, which an
 * apply creates and the export writes back byte for byte; a REST connection's auth kind cannot be). For tests of the format that need an inflow connector's secret ref.
 */
export function withInflowSecretRef<M extends { inflows: Record<string, { connection: { connector: string; config: Record<string, unknown>; secret?: { secret: string } } }> }>(model: M): M {
  const c = model.inflows['crm_leads']!.connection;
  c.connector = 'rest';
  c.config = { baseUrl: 'https://crm.example.test' };
  c.secret = { secret: 'CRM_KEY' };
  return model;
}
