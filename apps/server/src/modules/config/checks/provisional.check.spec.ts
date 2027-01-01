import type { Change, PackageModel } from '@wb/config-format';
import type { CheckInput } from '../plan/checks';
import { provisionalCheck } from './provisional.check';

const model = (rows: Record<string, unknown>[], withColumn = true): PackageModel =>
  ({
    tables: {
      items: {
        table: {
          key: 'items', data: 'config', rowKey: 'code',
          columns: [{ key: 'code', type: 'text' }, ...(withColumn ? [{ key: 'provisional', type: 'checkbox' }] : [])],
        },
        access: { grants: [], columns: [] },
        views: {},
        rows: { rows },
      },
    },
  }) as unknown as PackageModel;

const run = (desired: PackageModel, env: string, changes: Change[] = [{ op: 'change', id: 'rows:items', kind: 'rows', key: 'items' }]) =>
  provisionalCheck.run({ current: model([]), desired, changes, env: { name: env } } as unknown as CheckInput);

describe('[platform] config plan check: provisional catalogue rows', () => {
  const rows = [{ code: 'A1', provisional: true }, { code: 'B2', provisional: false }, { code: 'C3' }, { code: 'D4', provisional: true }];

  test('outside dev, rows tagged provisional block, by key and count only', async () => {
    const f = await run(model(rows), 'prod');
    expect(f).toEqual([expect.objectContaining({ check: 'provisional', verdict: 'blocks', objectId: 'rows:items', code: 'provisional_rows', count: 2, recordKeys: ['A1', 'D4'] })]);
  });

  test('in dev they only warn', async () => {
    expect((await run(model(rows), 'dev')).map((x) => x.verdict)).toEqual(['warns']);
  });

  test('no provisional rows, no such column, or no rows change: nothing', async () => {
    expect(await run(model([{ code: 'A1', provisional: false }]), 'prod')).toEqual([]);
    expect(await run(model([{ code: 'A1', provisional: true }], false), 'prod')).toEqual([]);
    expect(await run(model(rows), 'prod', [])).toEqual([]);
  });
});
