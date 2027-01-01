import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import type { ResolvedAccess, TableMeta } from '@wb/types';
import type { PhysicalColumnDTO } from '../tables/table-catalog';
import { locksFor, type StateLock } from '../access/workflow-access.service';
import { lockedForRows } from './row-masks';

// wb#712: `lockedForRows` tells an editor which cells the row's workflow state locks. Each guard below keeps it from
// telling the reader more than they can already see; removing any one of them fails a test here.

jest.mock('../access/workflow-access.service', () => ({ locksFor: jest.fn() }));
const locksForMock = locksFor as jest.MockedFunction<typeof locksFor>;

const WS = '0192f000-0000-7000-8000-000000000001';
const TBL = '0192f000-0000-7000-8000-000000000002';
const A = '0192f000-0000-7000-8000-0000000000a1';
const B = '0192f000-0000-7000-8000-0000000000a2';
const C = '0192f000-0000-7000-8000-0000000000a3';

function col(key: string): PhysicalColumnDTO {
  return { id: `id-${key}`, tableId: TBL, key, label: key, type: 'text', isSystem: false, deletedAt: null, physicalName: `c_${key}`, linkTableId: null, options: {} } as unknown as PhysicalColumnDTO;
}
const meta = (workflows: { workflowId: string; statusColumnId: string }[] = [{ workflowId: 'wf1', statusColumnId: 'id-status' }]): TableMeta =>
  ({
    table: { id: TBL, workspaceId: WS, workflows },
    schema: 'data_x',
    physicalName: 't_x',
    schemaVersion: 1,
    columnsByKey: new Map(['status', 'amount', 'notes', 'vendor'].map((k) => [k, col(k)])),
  }) as unknown as TableMeta;

type Access = Pick<ResolvedAccess, 'columns' | 'actions' | 'canManage' | 'rowPredicate'>;
/** An editor who sees the status column, edits `amount` and `notes`, and only reads `vendor`. */
const editor = (over: Partial<Access> = {}): Access =>
  ({ columns: { status: 'read', amount: 'edit', notes: 'edit', vendor: 'read' }, actions: ['view', 'edit'], canManage: false, rowPredicate: {}, ...over }) as Access;

const rec = (id: string, status: string | null) => ({ id, c_status: status });

/** A transaction whose only statement (the `edit` scope query) answers with `ids`; `seen` collects the SQL it was sent. */
function fakeTx(ids: string[] = [], seen: string[] = []) {
  class Conn {
    async executeQuery(q: CompiledQuery) {
      seen.push(q.sql);
      return { rows: ids.map((id) => ({ id })) };
    }
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncIterableIterator<never> {
      throw new Error('no streaming');
    }
  }
  class Driver extends DummyDriver {
    override async acquireConnection() {
      return new Conn() as never;
    }
  }
  return new Kysely<Record<string, never>>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
  }) as never;
}

beforeEach(() => {
  locksForMock.mockReset();
  // `approved` locks `amount` (read), `notes` (hidden) and `vendor` (read); any other state, or an unset one, locks nothing.
  locksForMock.mockImplementation(async (_tx, _ws, _table, statuses): Promise<Record<string, StateLock>> =>
    statuses.status === 'approved'
      ? { amount: { level: 'read', state: 'approved' }, notes: { level: 'hidden', state: 'approved' }, vendor: { level: 'read', state: 'approved' } }
      : {},
  );
});

describe('[rows] lockedForRows (wb#712 state locks on reads)', () => {
  test('lists the locked columns the reader can edit; a row with no locks gets no entry', async () => {
    const out = await lockedForRows(fakeTx(), meta(), editor(), [rec(A, 'approved'), rec(B, 'draft'), rec(C, null)]);
    expect(out).toEqual(new Map([[A, ['amount', 'notes']]]));
    expect(out.has(B)).toBe(false);
    expect(out.has(C)).toBe(false);
  });

  test('only columns at `edit` level are listed (a `read` column the state locks is left out)', async () => {
    const out = await lockedForRows(fakeTx(), meta(), editor({ columns: { status: 'read', amount: 'edit', notes: 'read', vendor: 'read' } }), [rec(A, 'approved')]);
    expect(out.get(A)).toEqual(['amount']);
  });

  test.each([
    ['absent from the reader’s columns', { amount: 'edit', notes: 'edit', vendor: 'read' }],
    ['at `hidden` level', { status: 'hidden', amount: 'edit', notes: 'edit', vendor: 'read' }],
  ])('a status column %s counts as unset: it derives no locks', async (_label, columns) => {
    const out = await lockedForRows(fakeTx(), meta(), editor({ columns: columns as Access['columns'] }), [rec(A, 'approved')]);
    expect(out.size).toBe(0);
    expect(locksForMock).toHaveBeenCalledWith(expect.anything(), WS, expect.anything(), { status: null });
    expect(locksForMock.mock.calls.some(([, , , s]) => s.status === 'approved')).toBe(false);
  });

  test('a reader with the `canManage` flag gets none', async () => {
    const out = await lockedForRows(fakeTx(), meta(), editor({ canManage: true }), [rec(A, 'approved')]);
    expect(out.size).toBe(0);
    expect(locksForMock).not.toHaveBeenCalled();
  });

  test('a reader holding the `manage` action gets none', async () => {
    const out = await lockedForRows(fakeTx(), meta(), editor({ actions: ['view', 'edit', 'manage'] }), [rec(A, 'approved')]);
    expect(out.size).toBe(0);
    expect(locksForMock).not.toHaveBeenCalled();
  });

  test('a reader without the `edit` action gets none', async () => {
    const out = await lockedForRows(fakeTx(), meta(), editor({ actions: ['view'] }), [rec(A, 'approved')]);
    expect(out.size).toBe(0);
    expect(locksForMock).not.toHaveBeenCalled();
  });

  test('a table without workflows, or no rows, gets none', async () => {
    expect((await lockedForRows(fakeTx(), meta([]), editor(), [rec(A, 'approved')])).size).toBe(0);
    expect((await lockedForRows(fakeTx(), meta(), editor(), [])).size).toBe(0);
    expect(locksForMock).not.toHaveBeenCalled();
  });

  test('rows outside the `edit` row predicate get none (one scope query, with the predicate)', async () => {
    const seen: string[] = [];
    const pred = { sql: '"r"."c_vendor" = $1::text', params: ['north'] };
    const out = await lockedForRows(fakeTx([A], seen), meta(), editor({ rowPredicate: { view: null, edit: pred } }), [rec(A, 'approved'), rec(B, 'approved')]);
    expect(out).toEqual(new Map([[A, ['amount', 'notes']]]));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('"r"."c_vendor" =');
    expect(seen[0]).toContain('private.assert_schema_version');
  });

  test('an unrestricted `edit` scope sends no scope query', async () => {
    const seen: string[] = [];
    const out = await lockedForRows(fakeTx([], seen), meta(), editor({ rowPredicate: { view: null, edit: null } }), [rec(A, 'approved')]);
    expect(out.get(A)).toEqual(['amount', 'notes']);
    expect(seen).toHaveLength(0);
  });

  test('looks up each distinct (visible) status once', async () => {
    const out = await lockedForRows(fakeTx(), meta(), editor(), [rec(A, 'approved'), rec(B, 'draft'), rec(C, 'approved')]);
    expect(locksForMock).toHaveBeenCalledTimes(2);
    expect(out).toEqual(new Map([[A, ['amount', 'notes']], [C, ['amount', 'notes']]]));
  });
});
