import type { Binding } from '@wb/types';
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { TenantContext } from '../../common/request-context';
import { BindingResolver } from './binding-resolver';

// The >10-bindings check is a declared-shape check before any table/row is touched, so it can be unit-tested with no
// real DbService/TableCatalog/RowsService/QueryService/access at all. The row budget and every access-dependent
// behaviour (real rows) live in test/integration/functions_bindings.int-spec.ts.
function resolverWithClock(now?: () => number): BindingResolver {
  const unused = undefined as never;
  return new BindingResolver(unused, unused, unused, unused, unused, now);
}

const ctx: TenantContext = { workspaceId: 'ws-1', actor: { kind: 'user', userId: 'u-1', roles: [], attributes: {} }, requestId: 'req-1' };

describe('[functions] binding resolver limits', () => {
  test('more than 10 lookup/query bindings -> binding_limit before touching any table', async () => {
    const resolver = resolverWithClock();
    const bindings: Binding[] = Array.from({ length: 11 }, (_, i) => ({ name: `b${i}`, kind: 'lookup', table: 'x', column: 'id' }));
    await expect(resolver.resolve(ctx, bindings, {})).rejects.toMatchObject({ code: 'binding_limit' });
  });

  test('resolution over 2 s -> binding_limit with the exact message', async () => {
    let calls = 0;
    const now = () => (calls++ === 0 ? 0 : 3000);
    const resolver = resolverWithClock(now);
    const bindings: Binding[] = [{ name: 'a', kind: 'actor' }];
    await expect(resolver.resolve(ctx, bindings, {})).rejects.toMatchObject({ code: 'binding_limit', message: 'Binding resolution took longer than 2 s' });
  });

  test('actor/form/calls bindings resolve with no table access at all', async () => {
    const resolver = resolverWithClock();
    const bindings: Binding[] = [{ name: 'a', kind: 'actor' }, { name: 'f', kind: 'form' }, { name: 'c', kind: 'calls' }];
    const values = await resolver.resolve(ctx, bindings, { form: { x: 1 }, calls: { y: 2 } });
    expect(values).toEqual({
      a: { id: 'u-1', kind: 'user', roles: [], attributes: {} },
      f: { x: 1 },
      c: { y: 2 },
    });
  });
});

describe('[functions] row binding reads a pending (this-transaction) row without touching the database', () => {
  const noopDb = { withTenant: async () => { throw new Error('the database must not be read'); } } as never;
  const catalog = { load: async () => { throw new Error('the catalog must not be read'); } } as never;
  const rows = { get: async () => { throw new Error('rows must not be read'); } } as never;

  test('env.pendingRow is the row; link cells are ids; env.row wins when both are given', async () => {
    const r = new BindingResolver(noopDb, catalog, rows, undefined as never, undefined as never);
    const pendingRow = { id: 'r-9', displayId: 'R-9', version: 1, values: { status: 'new', owner: { id: 'u-1', title: 'U' } } };
    await expect(r.resolve(ctx, [{ name: 'row', kind: 'row' }], { pendingRow } as never)).resolves.toMatchObject({ row: { id: 'r-9', values: { status: 'new', owner: 'u-1' } } });
    await expect(r.resolve(ctx, [{ name: 'row', kind: 'row' }], { row: { tableId: 't', rowId: 'r' }, pendingRow } as never)).rejects.toThrow(/must not be read/);
  });
});

describe('[functions] schema binding hides columns missing from the access map (fail closed)', () => {
  // Data-free: a Kysely whose driver answers the one key -> id lookup, and small fakes of the catalog and access port.
  const TABLE_ID = '00000000-0000-4000-8000-0000000000aa';
  const kysely = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => ({
        init: async () => {},
        acquireConnection: async () => ({
          executeQuery: async <R>() => ({ rows: [{ id: TABLE_ID }] as R[] }),
          streamQuery: async function* () {},
        }),
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        releaseConnection: async () => {},
        destroy: async () => {},
      }),
    },
  });
  const db = {
    withTenant: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) => fn(kysely),
  } as never;

  const col = (key: string, type: string, position: number) => ({
    id: `id-${key}`,
    key,
    label: key,
    type,
    position,
    required: false,
    unique: false,
    options: {},
    rules: [],
    linkTableId: null,
    isSystem: false,
    deletedAt: null,
  });
  const table = {
    table: {
      id: TABLE_ID,
      workflows: [{ statusColumnId: 'id-state', workflowId: 'wf-1' }],
    },
    columnsByKey: new Map([col('listed', 'text', 1), col('unlisted', 'text', 2), col('constructor', 'text', 3), col('state', 'status', 4)].map((c) => [c.key, c])),
  };
  const catalog = { load: async () => table } as never;
  const accessOf = (columns: Record<string, 'read' | 'edit' | 'hidden'>) =>
    ({
      effectiveAccess: async () => ({
        actions: ['view'],
        columns,
        rowPredicate: null,
      }),
    }) as never;

  test('an unlisted column and its status entry are left out of the schema; listed ones stay', async () => {
    const resolver = new BindingResolver(db, catalog, undefined as never, undefined as never, accessOf({ listed: 'edit' }));
    const out = (await resolver.resolve(ctx, [{ name: 's', kind: 'schema', tables: ['x'] }], {})) as {
      s: {
        x: { columns: { key: string }[]; statuses: Record<string, unknown> };
      };
    };
    expect(out.s.x.columns.map((c) => c.key)).toEqual(['listed']);
    expect(out.s.x.statuses).toEqual({});
  });

  test('a map that lists no columns at all hides them all (Object.prototype keys never leak in)', async () => {
    const resolver = new BindingResolver(db, catalog, undefined as never, undefined as never, accessOf({}));
    const out = (await resolver.resolve(ctx, [{ name: 's', kind: 'schema', tables: ['x'] }], {})) as { s: { x: { columns: unknown[] } } };
    expect(out.s.x.columns).toEqual([]);
  });
});

describe('[functions] row binding treats an archived row as not found (human decision, PR #22)', () => {
  const noopDb = { withTenant: async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({}) } as never;
  const catalog = { load: async () => ({}) } as never;
  const rowsOf = (archivedAt: string | null) =>
    ({ get: async () => ({ id: 'r-1', displayId: 'R-1', version: 1, values: {}, archivedAt }) }) as never;

  test('an archived row is not_found; a live row resolves', async () => {
    const env = { row: { tableId: 't-1', rowId: 'r-1' } };
    const archived = new BindingResolver(noopDb, catalog, rowsOf('2026-01-01T00:00:00Z'), undefined as never, undefined as never);
    await expect(archived.resolve(ctx, [{ name: 'row', kind: 'row' }], env)).rejects.toMatchObject({ code: 'not_found' });
    const live = new BindingResolver(noopDb, catalog, rowsOf(null), undefined as never, undefined as never);
    await expect(live.resolve(ctx, [{ name: 'row', kind: 'row' }], env)).resolves.toMatchObject({ row: { id: 'r-1' } });
  });
});

describe('[functions] schema binding hides a link target the actor cannot view (fail closed)', () => {
  const TABLE_ID = '00000000-0000-4000-8000-0000000000aa';
  const LINK_ID = '00000000-0000-4000-8000-0000000000bb';
  const GONE_ID = '00000000-0000-4000-8000-0000000000cc'; // another workspace / archived: the key lookup finds nothing
  const kysely = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => ({
        init: async () => {},
        acquireConnection: async () => ({
          executeQuery: async <R>() => ({ rows: [{ id: TABLE_ID, key: 'x' }, { id: LINK_ID, key: 'linked' }] as R[] }),
          streamQuery: async function* () {},
        }),
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        releaseConnection: async () => {},
        destroy: async () => {},
      }),
    },
  });
  const db = { withTenant: async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => fn(kysely) } as never;
  const col = (key: string, linkTableId: string | null, position: number) => ({
    id: `id-${key}`, key, label: key, type: linkTableId ? 'link' : 'text', position, required: false, unique: false, options: {}, rules: [], linkTableId, isSystem: false, deletedAt: null,
  });
  const table = {
    table: { id: TABLE_ID, workflows: [] },
    columnsByKey: new Map([col('a', LINK_ID, 1), col('b', GONE_ID, 2), col('c', null, 3)].map((c) => [c.key, c])),
  };
  const catalog = { load: async () => table } as never;
  const accessFor = (viewable: string[]) =>
    ({
      effectiveAccess: async (_c: unknown, tableId: string) => ({
        actions: viewable.includes(tableId) ? ['view'] : [],
        columns: { a: 'edit', b: 'edit', c: 'edit' },
        rowPredicate: null,
      }),
    }) as never;
  const linkTables = async (viewable: string[]) => {
    const resolver = new BindingResolver(db, catalog, undefined as never, undefined as never, accessFor(viewable));
    const out = (await resolver.resolve(ctx, [{ name: 's', kind: 'schema', tables: ['x'] }], {})) as { s: { x: { columns: { key: string; linkTable: string | null }[] } } };
    return Object.fromEntries(out.s.x.columns.map((c) => [c.key, c.linkTable]));
  };

  test('linkTable is the key only when the linked table is viewable; unknown targets and unviewable ones are null', async () => {
    expect(await linkTables([TABLE_ID, LINK_ID])).toEqual({ a: 'linked', b: null, c: null });
    expect(await linkTables([TABLE_ID])).toEqual({ a: null, b: null, c: null });
  });
});
