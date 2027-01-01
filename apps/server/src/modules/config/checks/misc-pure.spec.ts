import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { diffPackages, parsePackage, type Change, type PackageModel } from '@wb/config-format';
import type { CheckInput } from '../plan/checks';
import { expressionFit, expressionKind, inflowMappingCheck, packageIssueCode } from './inflow-mapping.check';
import { referencesCheck } from './references.check';
import { istText } from './schedules.check';

const FIXTURE = join(__dirname, '..', '..', '..', '..', '..', '..', 'packages', 'config-format', 'src', '__fixtures__', 'pkg');
function fixture(): PackageModel {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else files.set(relative(FIXTURE, join(dir, e.name)).split(sep).join('/'), readFileSync(join(dir, e.name), 'utf8'));
    }
  };
  walk(FIXTURE);
  return JSON.parse(JSON.stringify(parsePackage(files).model)) as PackageModel;
}

describe('[platform] config plan checks: pure helpers', () => {
  test('istText prints the IST wall clock', () => {
    expect(istText(new Date('2026-03-01T04:00:00Z'))).toBe('2026-03-01 09:30 IST');
  });
  test('expressionKind infers the kind from the outermost operation', () => {
    expect(expressionKind({ cat: [{ var: 'a' }, 'x'] })).toBe('text');
    expect(expressionKind({ '+': [{ var: 'a' }, 1] })).toBe('number');
    expect(expressionKind({ '>': [{ var: 'a' }, 1] })).toBe('boolean');
    expect(expressionKind({ var: 'a' })).toBeUndefined();
  });
  test('a missing mapping column is relabelled; other paths are not', () => {
    expect(packageIssueCode('unresolved_ref', 'inflows/k/mapping.yaml#mapping.2.column')).toBe('mapping_column_missing');
    expect(packageIssueCode('unresolved_ref', 'tables/t/table.yaml#columns.1.statusWorkflow')).toBe('unresolved_ref');
  });
});

describe('[platform] config plan checks: does an expression fit the column', () => {
  test('what works at runtime is never a blocker: numeric text, a literal number, substr, a variable, a number into a text column', () => {
    expect(expressionFit('5', 'number')).toBe('fits');
    expect(expressionFit('-12.5e3', 'currency')).toBe('fits');
    expect(expressionFit({ '+': [{ var: 'v' }, 1] }, 'text')).toBe('fits');
    expect(expressionFit({ '+': [{ var: 'v' }, 1] }, 'long_text')).toBe('fits');
    expect(expressionFit({ '+': [{ var: 'v' }, 1] }, 'number')).toBe('fits');
    expect(expressionFit({ var: 'v' }, 'number')).toBe('fits');
    expect(expressionFit({ '>': [{ var: 'v' }, 1] }, 'checkbox')).toBe('fits');
    expect(expressionFit({ cat: [{ var: 'a' }, 'x'] }, 'email')).toBe('fits');
  });
  test('text that cannot be a number is refused; text that might be one is only unsure', () => {
    expect(expressionFit('five', 'number')).toBe('fails');
    expect(expressionFit({ cat: [{ var: 'v' }, ' km'] }, 'number')).toBe('fails');
    expect(expressionFit({ substr: [{ var: 'v' }, 0, 3] }, 'number')).toBe('unsure');
    expect(expressionFit({ cat: [{ var: 'a' }, { var: 'b' }] }, 'currency')).toBe('unsure');
    expect(expressionFit({ if: [{ var: 'a' }, 'x', 'y'] }, 'number')).toBe('unsure');
  });
  test('a number into email, url or phone, and a boolean or text where it cannot go, fail', () => {
    for (const t of ['email', 'url', 'phone']) expect(expressionFit({ '+': [{ var: 'v' }, 1] }, t)).toBe('fails');
    expect(expressionFit(7, 'email')).toBe('fails');
    expect(expressionFit({ '>': [{ var: 'v' }, 1] }, 'number')).toBe('fails');
    expect(expressionFit({ '>': [{ var: 'v' }, 1] }, 'text')).toBe('fails');
    expect(expressionFit({ cat: [{ var: 'v' }] }, 'checkbox')).toBe('fails');
    expect(expressionFit({ '+': [1, 2] }, 'checkbox')).toBe('fails');
  });
  test('a column type that is not judged accepts anything', () => {
    expect(expressionFit({ '+': [1, 2] }, 'date')).toBe('fits');
  });
});

/** A check input over a hand-built desired model: the branches no real plan reaches (the plan's own package pass stops first). */
const input = (desired: PackageModel, changes: Change[] = []): CheckInput => ({ desired, current: desired, resolved: desired, changes }) as unknown as CheckInput;

describe('[platform] config plan checks: defences behind the package pass', () => {
  test('inflow_mapping reports a mapping to a column the table lacks, and judges the type of the rest', async () => {
    const m = fixture();
    const flow = m.inflows.crm_leads!;
    flow.mapping.mapping[1]!.column = 'no_such_column';
    flow.mapping.mapping[0]!.transform = { expression: { cat: [{ var: 'value' }, ' km'] } } as never;
    const changes = diffPackages(fixture(), m, { appliedRenames: new Set() }).filter((c) => c.kind === 'inflow') as Change[];
    expect(changes.length).toBeGreaterThan(0);
    const out = await inflowMappingCheck.run(input(m, changes));
    expect(out.map((f) => [f.code, f.verdict, f.recordKeys])).toEqual([
      ['mapping_type_mismatch', 'blocks', ['mapping[0]']],
      ['mapping_column_missing', 'blocks', ['mapping[1]']],
    ]);
    expect(JSON.stringify(out)).not.toContain('no_such_column');
  });
  test('inflow_mapping refuses matchBy on a column that is not a link', async () => {
    const m = fixture();
    m.inflows.crm_leads!.mapping.mapping[1]!.matchBy = 'reference';
    const changes = diffPackages(fixture(), m, { appliedRenames: new Set() }).filter((c) => c.kind === 'inflow') as Change[];
    const out = await inflowMappingCheck.run(input(m, changes));
    expect(out.map((f) => [f.code, f.verdict, f.recordKeys])).toEqual([['match_by_not_link', 'blocks', ['mapping[1]']]]);
  });
  describe('inflow_mapping matchBy on a link column', () => {
    const run = async (matchBy: string, mutate?: (m: PackageModel) => void) => {
      const m = fixture();
      const mm = fixture();
      const tableKey = mm.inflows.crm_leads!.sync.table;
      const target = mm.tables[tableKey]!.table.columns.find((c) => c.key === mm.inflows.crm_leads!.mapping.mapping[1]!.column)!;
      (target as { type: string }).type = 'link';
      (target as { link?: unknown }).link = { table: 'fee_schemes' };
      mm.inflows.crm_leads!.mapping.mapping[1]!.matchBy = matchBy;
      mutate?.(mm);
      const changes = diffPackages(m, mm, { appliedRenames: new Set() }).filter((c) => c.kind === 'inflow') as Change[];
      return (await inflowMappingCheck.run(input(mm, changes))).filter((f) => f.code.startsWith('match_by')).map((f) => [f.code, f.verdict, f.recordKeys]);
    };
    test('matchBy on a webhook sync blocks at plan time, not only at apply', async () => {
      expect(await run('reference', (m) => { m.inflows.crm_leads!.sync.trigger = 'webhook'; })).toEqual([['match_by_webhook', 'blocks', ['mapping[1]']]]);
    });
    test('a match column the linked table does not have blocks', async () => {
      expect(await run('no_such_column')).toEqual([['match_by_column_missing', 'blocks', ['mapping[1]']]]);
    });
    test('a match column that is not unique blocks; a unique one passes', async () => {
      const first = (m: PackageModel) => m.tables.fee_schemes!.table.columns[0]!;
      const key = (() => { const m = fixture(); return m.tables.fee_schemes!.table.columns[0]!.key; })();
      expect(await run(key, (m) => { (first(m) as { unique?: boolean }).unique = false; })).toEqual([['match_by_not_unique', 'blocks', ['mapping[1]']]]);
      expect(await run(key, (m) => { (first(m) as { unique?: boolean }).unique = true; })).toEqual([]);
    });
  });
  test('references reports an edge to an object the package does not hold (unresolved_ref), the owner and the target only', async () => {
    const m = fixture();
    m.inflows.crm_leads!.sync.table = 'no_such_table';
    const out = await referencesCheck.run(input(m));
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((f) => f.code === 'unresolved_ref' && f.verdict === 'blocks' && f.check === 'references')).toBe(true);
    expect(out.map((f) => f.objectId)).toContain('inflow:crm_leads');
  });
});
