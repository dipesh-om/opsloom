import type { TenantContext } from '../../../common/request-context';
import { RunAccess, markArchived } from './run-access';

// targetTitles is the rows module's own rule (covered by its specs and the SLA / my-tasks int specs); here it is a stub that answers per table,
// so this spec is about how RunAccess.viewableTitles keys what it gets back.
jest.mock('../../rows/query/row-reader', () => ({
  targetTitles: jest.fn(async (_tx: unknown, { meta }: { meta: { tableId: string } }, ids: string[]) => new Map(ids.map((id) => [id, `title of ${id} in ${meta.tableId}`]))),
  // the ids among `ids` that are archived rows: only 'old', and only in table tA (the same id in tB is a live row)
  archivedAmong: jest.fn(async (_tx: unknown, meta: { tableId: string }, ids: string[]) => new Set(meta.tableId === 'tA' ? ids.filter((id) => id === 'old') : [])),
}));

const ctx = { workspaceId: 'ws', actor: { kind: 'user', userId: 'u' } } as unknown as TenantContext;

function makeAccess() {
  const db = { withTenantRead: async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({}) };
  const access = { effectiveAccess: async () => ({ actions: ['view'], rowPredicate: {}, columns: {} }) };
  const catalog = { load: async (_tx: unknown, tableId: string) => ({ tableId }) };
  return new RunAccess(db as never, access as never, catalog as never);
}

describe('[engine] RunAccess.viewableTitles', () => {
  test('two tables that hold a row with the same id keep their own titles (the key is table id + row id, not the row id alone)', async () => {
    const titles = await makeAccess().viewableTitles(ctx, [
      { tableId: 'tA', rowId: 'same-uuid' },
      { tableId: 'tB', rowId: 'same-uuid' },
    ]);
    expect(titles.get('tA:same-uuid')).toBe('title of same-uuid in tA');
    expect(titles.get('tB:same-uuid')).toBe('title of same-uuid in tB');
    expect(titles.has('same-uuid')).toBe(false);
  });

  test('a standalone run (no table or row) gets no entry', async () => {
    const titles = await makeAccess().viewableTitles(ctx, [{ tableId: null, rowId: null }, { tableId: 'tA', rowId: null }]);
    expect(titles.size).toBe(0);
  });

  test('an archived record keeps its title with an "(archived) " marker; a live one has none, and the marker is per table', async () => {
    const titles = await makeAccess().viewableTitles(ctx, [
      { tableId: 'tA', rowId: 'old' },
      { tableId: 'tA', rowId: 'live' },
    ]);
    expect(titles.get('tA:old')).toBe('(archived) title of old in tA');
    expect(titles.get('tA:live')).toBe('title of live in tA');
  });

  test('the marker is per table: the same id archived in tA and live in tB marks only tA', async () => {
    const titles = await makeAccess().viewableTitles(ctx, [
      { tableId: 'tA', rowId: 'old' },
      { tableId: 'tB', rowId: 'old' },
    ]);
    expect(titles.get('tA:old')).toBe('(archived) title of old in tA');
    expect(titles.get('tB:old')).toBe('title of old in tB');
  });
});

describe('[engine] markArchived (the one rule for the \"(archived) \" marker, used by runs/sla, Recent and the Waiting list)', () => {
  test('an archived record with a title gets the marker; a live one does not', () => {
    expect(markArchived('Old inspection', true)).toBe('(archived) Old inspection');
    expect(markArchived('Old inspection', false)).toBe('Old inspection');
  });

  test('no title (hidden or not viewable) stays null, archived or not: the marker never shows that a hidden row is archived', () => {
    expect(markArchived(null, true)).toBeNull();
    expect(markArchived(null, false)).toBeNull();
  });
});

/** A transaction for kysely's `sql` template: it compiles to nothing and answers `rows`. */
const fakeTx = (rows: unknown[]) => ({
  getExecutor: () => ({
    transformQuery: (n: unknown) => n,
    compileQuery: (n: unknown) => ({ sql: '', parameters: [], query: n }),
    executeQuery: async () => ({ rows }),
  }),
});

describe('[security] [access] [engine] RunAccess.managesRunTables: the manage grant on EVERY table an id-less snapshot row could belong to', () => {
  const run = { id: 'r', workflowId: 'w', tableId: 'tA' as string | null, rowId: null, startedBy: null };
  /** `found`: what the one union read returns (bound tables and invoker tables); `manage`: per table; a table missing from `manage` throws. */
  const make = (found: { id: string; bound: boolean }[], manage: Record<string, boolean>) => {
    const db = { withTenantRead: async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx(found)) };
    const access = {
      effectiveAccess: async (_c: unknown, t: string) => {
        if (!(t in manage)) throw new Error('not found');
        return { canManage: manage[t] };
      },
    };
    return new RunAccess(db as never, access as never, {} as never);
  };

  test('a manager of every table (the run table, the bound table, a watched table) gets true', async () => {
    const ra = make([{ id: 'tA', bound: true }, { id: 'tB', bound: false }], { tA: true, tB: true });
    expect(await ra.managesRunTables(ctx, run)).toBe(true);
  });

  test('a manager of only some of them gets false (the rule is every table, not any)', async () => {
    const ra = make([{ id: 'tA', bound: true }, { id: 'tB', bound: false }], { tA: true, tB: false });
    expect(await ra.managesRunTables(ctx, run)).toBe(false);
  });

  test('a run on an old table after a rebind: the old table counts too', async () => {
    const ra = make([{ id: 'tNew', bound: true }], { tA: true, tNew: false });
    expect(await ra.managesRunTables(ctx, run)).toBe(false);
  });

  test('a table that cannot be resolved (it throws) grants nothing', async () => {
    const ra = make([{ id: 'tB', bound: true }], { tA: true });
    expect(await ra.managesRunTables(ctx, run)).toBe(false);
  });

  test('unbound (no run table, no binding): nothing to attribute, false, even with invoker tables', async () => {
    const ra = make([{ id: 'tB', bound: false }], { tB: true });
    expect(await ra.managesRunTables(ctx, { ...run, tableId: null })).toBe(false);
  });
});
