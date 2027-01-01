import { type TableMeta, uuidv7 } from '@wb/types';
import { type CompiledQuery, sql, type Transaction } from 'kysely';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import type { DB } from '../../src/db/schema.generated';
import { AccessService } from '../../src/modules/access/access.service';
import { RowWriter } from '../../src/modules/rows/row-writer';

import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, toTableMeta } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { SEED, type SeedUser } from '../support/tokens';
import { physicalOf } from '../support/physical';

// Task 15c (Rev 7 H5, 02-interfaces.md §3): `RowWriter.lockRows` — every table's shared advisory lock, sorted by
// table id ascending, before any row lock. Tags `[rows]`. This suite is the single owner of the `lockRows` behaviour
// (`rows_write.int-spec.ts` covers `write`/`setArchived`/`markSeen` only).

jest.setTimeout(60_000);

let t: TestApp;
let db: DbService;
let rowWriter: RowWriter;
let tables: TablesService;
const fakeAccess = new FakeRowAccess();

beforeAll(async () => {
  t = await createTestApp({ providers: [fakeAccess.provider()] });
  fakeAccess.delegateTo(t.app.get(AccessService));
  db = t.app.get(DbService);
  rowWriter = t.app.get(RowWriter);
  tables = t.app.get(TablesService);
});
afterEach(() => fakeAccess.reset());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const ctxOf = (user: SeedUser, workspaceId: string): TenantContext => ({
  workspaceId,
  actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} },
  requestId: `req-${user}`,
});
const actorOf = (user: SeedUser): Actor => ({ kind: 'user', userId: SEED.users[user], roles: [], attributes: {} });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** `reason.code` for a `PlatformError` or a raw pg error (SQLSTATE); the reason's message otherwise. */
function errCode(reason: unknown): string {
  if (reason && typeof reason === 'object' && 'code' in reason && typeof (reason as { code: unknown }).code === 'string') {
    return (reason as { code: string }).code;
  }
  return reason instanceof Error ? reason.message : String(reason);
}

interface Logged {
  sql: string;
  params: readonly unknown[];
}

/**
 * Wraps `tx.getExecutor()` so every statement `lockRows` runs through the raw `sql` tag (its only way of talking to
 * the database) is recorded in order — `sql`...`.execute(tx)` calls `tx.getExecutor().executeQuery(compiledQuery)`
 * directly (Kysely's `RawBuilder.execute`), so proxying the executor this call returns captures every statement
 * without touching production code. `tx` itself is otherwise passed straight through: the caller still commits/rolls
 * back the real transaction.
 */
function spyExecutor(tx: Transaction<DB>): { log: Logged[]; spied: Transaction<DB> } {
  const log: Logged[] = [];
  const baseExecutor = tx.getExecutor();
  const spiedExecutor = new Proxy(baseExecutor, {
    get(target, prop, receiver) {
      if (prop === 'executeQuery') {
        return async (compiledQuery: CompiledQuery, options?: unknown) => {
          log.push({ sql: compiledQuery.sql, params: compiledQuery.parameters });
          return (target.executeQuery as (q: CompiledQuery, o?: unknown) => unknown)(compiledQuery, options);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  const spied = new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop === 'getExecutor') return () => spiedExecutor;
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { log, spied: spied as Transaction<DB> };
}

/** Statement kind, ignoring `TableCatalog.load`'s own metadata reads and role switches. */
function kindOf(e: Logged): 'advisory' | 'forUpdate' | 'other' {
  if (/pg_advisory_xact_lock_shared\(/.test(e.sql)) return 'advisory';
  if (/for update/i.test(e.sql)) return 'forUpdate';
  return 'other';
}

/** Polls `pg_stat_activity` for a backend (other than `excludePid`) blocked taking an EXCLUSIVE advisory lock. */
async function waitForAdvisoryWait(excludePid: number, timeoutMs = 2_500): Promise<{ wait_event_type: string; wait_event: string } | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const rows = await adminSql<{ wait_event_type: string; wait_event: string }>(
      `select wait_event_type, wait_event from pg_stat_activity
       where pid <> $1 and wait_event_type = 'Lock' and query ilike '%pg_advisory_xact_lock(%'`,
      [excludePid],
    );
    if (rows.length > 0) return rows[0]!;
    await sleep(30);
  }
  return null;
}

describe('[rows] lock order (Rev 7 H5)', () => {
  let ws: string;
  let t1: Awaited<ReturnType<typeof makeTable>>;
  let t2: Awaited<ReturnType<typeof makeTable>>;
  let metaT1: TableMeta;
  let metaT2: TableMeta;
  let rowA: { id: string };
  let rowB: { id: string };

  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    t1 = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    t2 = await makeTable(ws, 'bob', 'invoices', [colReq('text', { key: 'name' })]);
    metaT1 = await toTableMeta(t1);
    metaT2 = await toTableMeta(t2);
    rowA = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, metaT1, null, { name: 'A' }, 'api', actorOf('bob')));
    rowB = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, metaT2, null, { name: 'B' }, 'api', actorOf('bob')));
  });

  test('all advisory locks are taken before any row lock, in table-id order', async () => {
    const [minId, maxId] = [t1.id, t2.id].sort();
    const minRow = minId === t1.id ? rowA.id : rowB.id;
    const maxRow = minId === t1.id ? rowB.id : rowA.id;
    // input order deliberately reversed (max table first): `lockRows` must still process ascending.
    const refs = [
      { tableId: maxId, rowId: maxRow },
      { tableId: minId, rowId: minRow },
    ];

    let log: Logged[] = [];
    await db.withTenant(ctxOf('bob', ws), async (tx) => {
      const spy = spyExecutor(tx);
      await rowWriter.lockRows(spy.spied, refs);
      log = spy.log;
    });

    const kinds = log.map(kindOf);
    const advisoryIdx = kinds.flatMap((k, i) => (k === 'advisory' ? [i] : []));
    const forUpdateIdx = kinds.flatMap((k, i) => (k === 'forUpdate' ? [i] : []));
    expect(advisoryIdx).toHaveLength(2);
    expect(forUpdateIdx).toHaveLength(2);
    // every advisory lock strictly before every row lock
    expect(Math.max(...advisoryIdx)).toBeLessThan(Math.min(...forUpdateIdx));
    // advisory locks: table-id ascending, regardless of the caller's (reversed) input order
    expect([log[advisoryIdx[0]!]!.params[0], log[advisoryIdx[1]!]!.params[0]]).toEqual([minId, maxId]);
    // row locks: same ascending table order
    expect(log[forUpdateIdx[0]!]!.sql).toContain(await physicalOf(adminSql, minId));
    expect(log[forUpdateIdx[1]!]!.sql).toContain(await physicalOf(adminSql, maxId));
  });

  test('a DDL waits on the advisory lock, not on a relation lock, while lockRows holds', async () => {
    const gate = deferred();
    const heldPid = deferred<number>();
    const held = db.withTenant(ctxOf('bob', ws), async (tx) => {
      // input order reversed on purpose; `lockRows` still ends up locking t1 before t2 (or vice versa) consistently.
      await rowWriter.lockRows(tx, [
        { tableId: t2.id, rowId: rowB.id },
        { tableId: t1.id, rowId: rowA.id },
      ]);
      const pid = (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(tx)).rows[0]!.pid;
      heldPid.resolve(pid);
      await gate.promise;
    });
    const excludePid = await heldPid.promise;

    const ddl = tables.addColumn(ctxOf('bob', ws), t2.id, colReq('text', { key: 'x' }));

    const wait = await waitForAdvisoryWait(excludePid);
    expect(wait).toMatchObject({ wait_event_type: 'Lock', wait_event: 'advisory' });

    gate.resolve();
    await held;
    const col = await ddl;
    expect(col).toMatchObject({ key: 'x', type: 'text' });
  });

  test('concurrent transitions in opposite row order and DDL never deadlock (20 iterations)', async () => {
    const commitLike = (refs: { tableId: string; rowId: string }[]): Promise<void> =>
      db.withTenant(ctxOf('bob', ws), async (tx) => {
        await rowWriter.lockRows(tx, refs);
        await rowWriter.write(tx, metaT1, rowA.id, { name: `a-${uuidv7()}` }, 'api', actorOf('bob'));
        await rowWriter.write(tx, metaT2, rowB.id, { name: `b-${uuidv7()}` }, 'api', actorOf('bob'));
      });

    for (let i = 0; i < 20; i++) {
      const results = await Promise.allSettled([
        commitLike([
          { tableId: t1.id, rowId: rowA.id },
          { tableId: t2.id, rowId: rowB.id },
        ]),
        commitLike([
          { tableId: t2.id, rowId: rowB.id },
          { tableId: t1.id, rowId: rowA.id },
        ]),
        tables.addColumn(ctxOf('bob', ws), t2.id, colReq('text', { key: `k${i}` })),
      ]);
      const badCodes = results
        .flatMap((r) => (r.status === 'rejected' ? [errCode(r.reason)] : []))
        .filter((c) => c !== 'schema_changed' && c !== '55P03'); // 55P03 lock_not_available: withDdl's own lock_timeout, not a deadlock
      expect(badCodes).toEqual([]); // above all: never '40P01' (deadlock_detected)
    }
  });

  test('duplicate refs and unknown row ids are harmless', async () => {
    await expect(
      db.withTenant(ctxOf('bob', ws), (tx) =>
        rowWriter.lockRows(tx, [
          { tableId: t1.id, rowId: rowA.id },
          { tableId: t1.id, rowId: rowA.id }, // duplicate
          { tableId: t1.id, rowId: uuidv7() }, // unknown row, live table
          { tableId: uuidv7(), rowId: uuidv7() }, // unknown table entirely
        ]),
      ),
    ).resolves.toBeUndefined();
  });
});
