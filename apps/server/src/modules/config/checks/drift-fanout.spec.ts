import { parsePackage, type Change, type PackageModel } from '@wb/config-format';
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { PlatformError } from '../../../common/errors';
import type { CheckInput } from '../plan/checks';
import { driftCheck } from './drift.check';
import { fanOutRows } from './schedules.check';

const mockLoad = jest.fn();
const mockCountSource = jest.fn();
const mockCount = jest.fn();
jest.mock('../../tables/table-catalog', () => ({ TableCatalog: jest.fn().mockImplementation(() => ({ load: (...a: unknown[]) => mockLoad(...a) })) }));
jest.mock('../../rows/query/compile', () => ({ countSource: (...a: unknown[]) => mockCountSource(...a) }));
jest.mock('../../rows/query/total', () => ({ countStatement: (...a: unknown[]) => mockCount(...a) }));

/** A database that answers by the text of the query and records every statement: no server needed. */
function fakeDb(answer: (text: string) => Record<string, unknown>[]): { db: Kysely<never>; seen: string[] } {
  const seen: string[] = [];
  const conn: DatabaseConnection = {
    async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
      seen.push(q.sql);
      return { rows: answer(q.sql) as R[] };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncIterableIterator<never> {
      throw new Error('no stream');
    },
  };
  const driver: Driver = { init: async () => undefined, acquireConnection: async () => conn, beginTransaction: async () => undefined, commitTransaction: async () => undefined, rollbackTransaction: async () => undefined, releaseConnection: async () => undefined, destroy: async () => undefined };
  const db = new Kysely<never>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver, createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() } });
  return { db, seen };
}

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

describe('[platform] drift check: only "no file of its own" is skipped', () => {
  const input = (tx: unknown, changes: Change[]): CheckInput => ({ tx, ctx: { workspaceId: '00000000-0000-4000-8000-000000000001' }, current: fixture(), changes }) as unknown as CheckInput;

  test('an object that has no file of its own (its table is not in the package) is skipped, not reported', async () => {
    const { db } = fakeDb(() => [{ object_id: 'column:no_such_table.c', hash: 'x' }]);
    const change = { op: 'change', kind: 'column', key: 'no_such_table.c', id: 'column:no_such_table.c' } as unknown as Change;
    await expect(driftCheck.run(input(db, [change]))).resolves.toEqual([]);
  });

  test('an unknown object kind is an error (the plan fails), never a silent skip', async () => {
    const { db } = fakeDb(() => [{ object_id: 'gizmo:g', hash: 'x' }]);
    const change = { op: 'change', kind: 'gizmo', key: 'g', id: 'gizmo:g' } as unknown as Change;
    await expect(driftCheck.run(input(db, [change]))).rejects.toThrow(/unknown object kind/);
  });
});

describe('[platform] schedules check: the fan-out count', () => {
  const fan = { table: 'car_handovers' };
  function run(over: () => Promise<unknown>): { call: Promise<number | null>; seen: string[] } {
    const { db, seen } = fakeDb((text) => (text.includes('data_tables') ? [{ id: 't1' }] : text.includes('current_user') ? [{ cu: 'u', su: 'u' }] : text.includes('current_setting') ? [{ v: '0' }] : []));
    mockLoad.mockImplementation(over);
    const i = { tx: db, ctx: { workspaceId: '00000000-0000-4000-8000-000000000001' }, reader: (fn: (tx: unknown) => Promise<unknown>) => fn(db) } as unknown as CheckInput;
    return { call: fanOutRows(i, fan), seen };
  }
  beforeEach(() => {
    mockLoad.mockReset();
    mockCountSource.mockReset().mockReturnValue({ rel: 'r', where: {} });
    mockCount.mockReset().mockReturnValue({ execute: async () => ({ rows: [{ n: 7 }] }) });
  });

  test('unknown_column (a filter on a column the target lacks) is "nothing to count"', async () => {
    mockCountSource.mockImplementation(() => {
      throw new PlatformError('unknown_column', 'Unknown column: x', { column: 'x' });
    });
    await expect(run(async () => ({})).call).resolves.toBeNull();
  });

  test('any other error is thrown (so the plan fails), and a count runs under a statement timeout that is put back', async () => {
    mockCountSource.mockImplementation(() => {
      throw new Error('driver exploded');
    });
    await expect(run(async () => ({})).call).rejects.toThrow('driver exploded');
    mockCountSource.mockReturnValue({ rel: 'r', where: {} });
    const { call, seen } = run(async () => ({}));
    await expect(call).resolves.toBe(7);
    const timeouts = seen.filter((q) => q.includes("set_config('statement_timeout'"));
    expect(timeouts).toHaveLength(2);
    expect(seen.findIndex((q) => q.includes("set_config('statement_timeout'"))).toBeLessThan(seen.findIndex((q) => q.includes("set_config('role'")));
  });
});
