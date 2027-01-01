import type { TenantContext } from '../../src/common/request-context';
import { DbService, PG_POOL } from '../../src/db/db.service';
import { metadataCache } from '../../src/db/metadata-cache';
import { AccessService } from '../../src/modules/access/access.service';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';
import { sql } from 'kysely';
import type { Pool } from 'pg';

// Per-process metadata cache (db/metadata-cache.ts), end to end against Postgres: hits issue no metadata query (one
// version read), every committed builder write (this process, another connection, any SQL) is seen by the very next
// lookup through the per-workspace metadata version (NOTIFY is only an accelerator), tenants never share an entry,
// schema_version / ddl_in_progress semantics are unchanged, TTL expiry.

jest.setTimeout(60_000);

let t: TestApp;
let db: DbService;
let catalog: TableCatalog;
let rowWriter: RowWriter;
let access: AccessService;
let statements: string[] = [];

const ctxOf = (user: SeedUser, workspaceId: string): TenantContext => ({
  workspaceId,
  actor: { kind: 'user', userId: SEED.users[user], roles: ['admin'], attributes: {} },
  requestId: `req-${user}`,
});
const META_TABLES = /public\.(data_tables|data_columns|table_workflows|invokers|table_access|column_access|module_access|workflow_access|transitions)\b/;
const metaReads = (): number => statements.filter((s) => META_TABLES.test(s) && /^\s*(select|with)/i.test(s)).length;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(20);
  }
}

beforeAll(async () => {
  t = await createTestApp();
  db = t.app.get(DbService);
  catalog = t.app.get(TableCatalog);
  rowWriter = t.app.get(RowWriter);
  access = t.app.get(AccessService);
  // count every statement the app's pool sends
  const pool = t.app.get<Pool>(PG_POOL);
  const connect = pool.connect.bind(pool) as (...a: unknown[]) => Promise<any>;
  const seen = new WeakSet<object>();
  (pool as any).connect = async (...a: unknown[]) => {
    const client = await connect(...a);
    if (!client || typeof client.query !== 'function') return client;
    if (!seen.has(client)) {
      seen.add(client);
      const q = client.query.bind(client);
      client.query = (...args: any[]) => {
        const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
        if (typeof text === 'string') statements.push(text);
        return q(...args);
      };
    }
    return client;
  };
  await until(() => metadataCache.active, 10_000); // the NOTIFY listener is connected
});
beforeEach(() => {
  metadataCache.invalidateAll();
  statements = [];
});
afterAll(async () => {
  metadataCache.configure({ ttlMs: 30_000 });
  await dropCreatedWorkspaces();
  await t?.close();
});

async function setup(): Promise<{ ws: string; tableId: string; ctx: TenantContext }> {
  const ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
  const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' }), colReq('number', { key: 'qty' })]);
  return { ws, tableId: tbl.id, ctx: ctxOf('bob', ws) };
}
const load = (ctx: TenantContext, tableId: string, scope: object = {}) =>
  db.withTenant(ctx, (tx) => catalog.load(tx, tableId, { workspaceId: ctx.workspaceId, ...scope }));

describe('[tables] metadata cache: hits', () => {
  test('a second load of the same table issues no metadata query and returns an equal, unshared value', async () => {
    const { tableId, ctx } = await setup();
    const first = await load(ctx, tableId);
    statements = [];
    const second = await load(ctx, tableId);
    expect(metaReads()).toBe(0);
    expect(statements.filter((s) => /public\./.test(s))).toEqual([]);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    second.columnsByKey.delete('name'); // a caller mutating its copy cannot poison the cache
    expect((await load(ctx, tableId)).columnsByKey.has('name')).toBe(true);
  });

  test('effective access of the same table is served without grant/column_access/workflow queries', async () => {
    const { tableId, ctx } = await setup();
    await access.effectiveAccess(ctx, tableId);
    statements = [];
    const again = await access.effectiveAccess(ctx, tableId);
    expect(metaReads()).toBe(0);
    expect(again.actions).toContain('view');
  });

  test('the workspace schema name is read once', async () => {
    const { ws, ctx } = await setup();
    const { WorkspaceSchemas } = await import('../../src/modules/tables/workspace-schemas');
    const a = await db.withTenant(ctx, (tx) => WorkspaceSchemas.of(tx, ws));
    statements = [];
    const b = await db.withTenant(ctx, (tx) => WorkspaceSchemas.of(tx, ws));
    expect(b).toBe(a);
    expect(statements.filter((s) => /from public\.workspaces/.test(s))).toEqual([]);
  });

  test('kill switch: ttl 0 reads the database every time, and the TTL expires entries', async () => {
    const { tableId, ctx } = await setup();
    await load(ctx, tableId);
    metadataCache.configure({ ttlMs: 60 });
    metadataCache.invalidateAll();
    try {
      await load(ctx, tableId); // refill under the short ttl
      await sleep(120);
      statements = [];
      await load(ctx, tableId);
      expect(metaReads()).toBeGreaterThan(0); // expired
      metadataCache.configure({ ttlMs: 0 });
      statements = [];
      await load(ctx, tableId);
      await load(ctx, tableId);
      expect(statements.filter((s) => /from public\.data_columns/.test(s)).length).toBe(2);
    } finally {
      metadataCache.configure({ ttlMs: 30_000 });
    }
  });
});

describe('[tables] metadata cache: invalidation in the same process', () => {
  test('adding a column (DDL through the API) is visible to the very next load', async () => {
    const { tableId, ctx } = await setup();
    const before = await load(ctx, tableId);
    expect(before.columnsByKey.has('extra')).toBe(false);
    const r = await as('bob').post(`/v1/tables/${tableId}/columns`).send(colReq('text', { key: 'extra' }));
    expect(r.status).toBeLessThan(300);
    const after = await load(ctx, tableId);
    expect(after.columnsByKey.has('extra')).toBe(true);
    expect(after.schemaVersion).toBeGreaterThan(before.schemaVersion);
  });

  test('a table access change committed by the app is visible to the next effectiveAccess, with no wait', async () => {
    const { ws, tableId } = await setup();
    const memberCtx = ctxOf('bob', ws);
    const warm = await access.effectiveAccess(memberCtx, tableId);
    expect(warm.actions).toContain('view');
    await db.withTenant(memberCtx, async (tx) => {
      await sql`delete from public.table_access where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid`.execute(tx);
    });
    // bob is an admin: the grant row is irrelevant to him, so assert at the raw level: the cached raw inputs were dropped
    statements = [];
    await access.effectiveAccess(memberCtx, tableId);
    expect(metaReads()).toBeGreaterThan(0);
  });

  test('inside the writing transaction and until its commit is processed, reads bypass the cache and see their own writes', async () => {
    const { ws, tableId, ctx } = await setup();
    await load(ctx, tableId); // warm
    const seenInTx = await db.withTenant(ctx, async (tx) => {
      await sql`update public.data_columns set label = 'renamed in tx' where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and key = 'name'`.execute(tx);
      const m = await catalog.load(tx, tableId, { workspaceId: ws });
      return m.columnsByKey.get('name')!.label;
    });
    expect(seenInTx).toBe('renamed in tx');
    expect((await load(ctx, tableId)).columnsByKey.get('name')!.label).toBe('renamed in tx');
  });

  test('a rolled-back metadata write leaves nothing stale and the cache usable', async () => {
    const { ws, tableId, ctx } = await setup();
    await load(ctx, tableId);
    await expect(
      db.withTenant(ctx, async (tx) => {
        await sql`update public.data_columns set label = 'never' where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and key = 'name'`.execute(tx);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await load(ctx, tableId)).columnsByKey.get('name')!.label).not.toBe('never');
    statements = [];
    await load(ctx, tableId);
    expect(metaReads()).toBe(0);
  });
});

async function fromAnotherConnection(statementsToRun: Array<[string, unknown[]]>, hold?: () => Promise<void>): Promise<void> {
  const other = await adminClient();
  try {
    await other.query('begin');
    for (const [q, p] of statementsToRun) await other.query(q, p);
    if (hold) await hold();
    await other.query('commit');
  } finally {
    other.release();
  }
}

describe('[tables] metadata cache: cross-process invalidation', () => {
  test('a metadata commit by ANOTHER connection is seen by the very next load (version), even if every NOTIFY is lost', async () => {
    const { ws, tableId, ctx } = await setup();
    await load(ctx, tableId);
    const lost = jest.spyOn(metadataCache, 'receive').mockImplementation(() => undefined); // NOTIFY never arrives
    try {
      await fromAnotherConnection([[`update public.data_columns set label = 'from another process' where workspace_id = $1 and table_id = $2 and key = 'name'`, [ws, tableId]]]);
      expect((await load(ctx, tableId)).columnsByKey.get('name')!.label).toBe('from another process');
    } finally {
      lost.mockRestore();
    }
  });

  test('a revoke committed by another process is enforced on the very next effectiveAccess, with NOTIFY lost', async () => {
    const { ws, tableId } = await setup();
    const roleKey = 'viewer';
    await fromAnotherConnection([[`insert into public.table_access (workspace_id, table_id, role_key, actions) values ($1, $2, $3, array['view'])`, [ws, tableId, roleKey]]]);
    const viewer: TenantContext = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.bob, roles: [roleKey], attributes: {} }, requestId: 'req-viewer' };
    const lost = jest.spyOn(metadataCache, 'receive').mockImplementation(() => undefined);
    try {
      expect((await access.effectiveAccess(viewer, tableId)).actions).toContain('view'); // granted, and the raw inputs are now cached
      await fromAnotherConnection([[`delete from public.table_access where workspace_id = $1 and table_id = $2 and role_key = $3`, [ws, tableId, roleKey]]]);
      statements = [];
      const after = await access.effectiveAccess(viewer, tableId).then(
        (r) => r.actions,
        () => [] as string[],
      );
      expect(after).not.toContain('view'); // the revoked grant is gone at once, from the database
      expect(metaReads()).toBeGreaterThan(0); // and it was re-read, not served from the cache
    } finally {
      lost.mockRestore();
    }
  });

  test('an uncommitted metadata write in another connection never blocks or taints readers; its commit is seen at once', async () => {
    const { ws, tableId, ctx } = await setup();
    await load(ctx, tableId);
    await fromAnotherConnection([[`update public.data_columns set label = 'long writer' where workspace_id = $1 and table_id = $2 and key = 'name'`, [ws, tableId]]], async () => {
      statements = [];
      const during = await load(ctx, tableId); // the writer is still open (any age): readers see committed data and keep hitting
      expect(during.columnsByKey.get('name')!.label).not.toBe('long writer');
      expect(metaReads()).toBe(0);
    });
    expect((await load(ctx, tableId)).columnsByKey.get('name')!.label).toBe('long writer');
  });

  test('a commit in workspace A does not drop workspace B entries', async () => {
    const a = await setup();
    const b = await setup();
    await load(a.ctx, a.tableId);
    await load(b.ctx, b.tableId);
    await fromAnotherConnection([[`update public.data_columns set label = 'x' where workspace_id = $1 and table_id = $2 and key = 'name'`, [a.ws, a.tableId]]]);
    expect((await load(a.ctx, a.tableId)).columnsByKey.get('name')!.label).toBe('x');
    statements = [];
    await load(b.ctx, b.tableId);
    expect(metaReads()).toBe(0);
  });

  test('backfill bookkeeping (calc_cursor) does not bump the version: the cached entry keeps hitting', async () => {
    const { ws, tableId, ctx } = await setup();
    await load(ctx, tableId);
    await fromAnotherConnection([[`update public.data_columns set calc_cursor = gen_random_uuid() where workspace_id = $1 and table_id = $2 and key = 'name'`, [ws, tableId]]]);
    statements = [];
    await load(ctx, tableId);
    expect(metaReads()).toBe(0);
  });

  test('a multi-row UPDATE bumps the version of its own workspace only', async () => {
    const a = await setup();
    const b = await setup();
    const ver = async (ws: string): Promise<string> => String((await adminSql(`select version::text v from private.metadata_state($1)`, [ws]))[0].v);
    const [va, vb] = [await ver(a.ws), await ver(b.ws)];
    await adminSql(`update public.data_columns set label = label || '!' where workspace_id = $1 and table_id = $2`, [a.ws, a.tableId]);
    expect(await ver(a.ws)).not.toBe(va);
    expect(await ver(b.ws)).toBe(vb);
  });

  test('listenerDown() makes lookups read the database and listenerUp() re-enables the cache (flag toggle, no real connection loss)', async () => {
    const { tableId, ctx } = await setup();
    await load(ctx, tableId);
    metadataCache.listenerDown();
    try {
      statements = [];
      await load(ctx, tableId);
      expect(metaReads()).toBeGreaterThan(0); // read from the database, nothing served
    } finally {
      metadataCache.listenerUp();
    }
    await load(ctx, tableId);
    statements = [];
    await load(ctx, tableId);
    expect(metaReads()).toBe(0);
  });
});

describe('[tables] metadata cache: transactions without a workspace bypass the cache', () => {
  test('a queue/no-actor transaction never reads or fills the cache (and issues no version read)', async () => {
    const { tableId, ctx } = await setup();
    await load(ctx, tableId);
    const size = metadataCache.size;
    statements = [];
    await expect(db.withQueue('req-queue', (tx) => catalog.load(tx, tableId))).rejects.toMatchObject({ code: 'not_found' });
    expect(statements.some((q) => /metadata_state/.test(q))).toBe(false);
    expect(metadataCache.size).toBe(size);
  });
});

describe('[tables] metadata cache: tenant isolation', () => {
  test("workspace A's cached table is never served to workspace B: not_found for a scoped load, and the unscoped one is not cached under B", async () => {
    const a = await setup();
    const bWs = (await makeWorkspace('alice', { carol: 'admin' })).id; // alice belongs to both
    await load(a.ctx, a.tableId); // cached under A
    const bCtx = ctxOf('alice', bWs);
    await expect(db.withTenant(bCtx, (tx) => catalog.load(tx, a.tableId, { workspaceId: bWs }))).rejects.toMatchObject({ code: 'not_found' });
    // a user who is not in A at all, acting in B
    const carolB = ctxOf('carol', bWs);
    await expect(db.withTenant(carolB, (tx) => catalog.load(tx, a.tableId))).rejects.toMatchObject({ code: 'not_found' });
    // alice (member of both) loads A's table unscoped from a B transaction: the database answers (RLS lets her), and it is not cached
    const viaB = await db.withTenant(bCtx, (tx) => catalog.load(tx, a.tableId));
    expect(viaB.table.workspaceId).toBe(a.ws);
    statements = [];
    await db.withTenant(bCtx, (tx) => catalog.load(tx, a.tableId));
    expect(statements.filter((s) => /from public\.data_columns/.test(s)).length).toBe(1);
  });

  test('two workspaces each cache their own tables independently', async () => {
    const a = await setup();
    const b = await setup();
    const ma = await load(a.ctx, a.tableId);
    const mb = await load(b.ctx, b.tableId);
    expect(ma.table.workspaceId).toBe(a.ws);
    expect(mb.table.workspaceId).toBe(b.ws);
    expect((await load(a.ctx, a.tableId)).table.workspaceId).toBe(a.ws);
    expect((await load(b.ctx, b.tableId)).table.workspaceId).toBe(b.ws);
  });
});

describe('[rows] metadata cache: schema_version / ddl_in_progress semantics are unchanged', () => {
  test('a write with metadata from before a DDL still fails schema_changed even with the cache warm', async () => {
    const { tableId, ctx } = await setup();
    const stale = await load(ctx, tableId);
    const r = await as('bob').post(`/v1/columns/${stale.columnsByKey.get('qty')!.id}/change-type`).send({ type: 'text', dryRun: false });
    expect(r.status).toBeLessThan(300);
    await expect(
      db.withTenant(ctx, (tx) => rowWriter.write(tx, stale, null, { qty: 5 }, 'api', { kind: 'user', userId: SEED.users.bob, roles: ['admin'], attributes: {} })),
    ).rejects.toMatchObject({ code: 'schema_changed' });
  });

  test('a schema_version bump committed behind the app (another connection) is seen by the very next load', async () => {
    const { tableId, ctx } = await setup();
    const warm = await load(ctx, tableId);
    await fromAnotherConnection([[`update public.data_tables set schema_version = schema_version + 1 where id = $1`, [tableId]]]);
    expect((await load(ctx, tableId)).schemaVersion).toBe(warm.schemaVersion + 1);
  });

  test('ddl_in_progress set and cleared behind the cache is seen at once, both ways', async () => {
    const { tableId, ctx } = await setup();
    expect((await load(ctx, tableId)).table.ddlInProgress).toBe(false);
    await fromAnotherConnection([[`update public.data_tables set ddl_in_progress = true where id = $1`, [tableId]]]);
    expect((await load(ctx, tableId)).table.ddlInProgress).toBe(true);
    await fromAnotherConnection([[`update public.data_tables set ddl_in_progress = false where id = $1`, [tableId]]]);
    expect((await load(ctx, tableId)).table.ddlInProgress).toBe(false);
  });

  test('a row insert after the table was archived is refused although the archived table was cached', async () => {
    const { tableId, ctx } = await setup();
    const meta = await load(ctx, tableId);
    const r = await as('bob').post(`/v1/tables/${tableId}/archive`).send({});
    expect(r.status).toBeLessThan(300);
    await expect(
      db.withTenant(ctx, (tx) => rowWriter.write(tx, meta, null, { name: 'x' }, 'api', { kind: 'user', userId: SEED.users.bob, roles: ['admin'], attributes: {} })),
    ).rejects.toMatchObject({ code: 'table_archived' });
  });
});

describe('[rows] metadata cache: queries per row operation (cache off vs on)', () => {
  test('an insert and an update issue far fewer metadata statements with the cache on', async () => {
    const { tableId, ctx } = await setup();
    const actor = { kind: 'user', userId: SEED.users.bob, roles: ['admin'], attributes: {} } as { kind: 'user'; userId: string; roles: string[]; attributes: Record<string, never> };
    const op = async (): Promise<string[]> => {
      statements = [];
      const meta = await load(ctx, tableId);
      const row = await db.withTenant(ctx, (tx) => rowWriter.write(tx, meta, null, { name: 'n', qty: 1 }, 'api', actor));
      await db.withTenant(ctx, (tx) => rowWriter.write(tx, meta, row.id, { qty: 2 }, 'api', actor));
      return statements.slice();
    };
    metadataCache.configure({ ttlMs: 0 });
    const off = await op();
    metadataCache.configure({ ttlMs: 30_000 });
    metadataCache.invalidateAll();
    await op(); // warm
    const on = await op();
    // eslint-disable-next-line no-console
    console.log(`metadata-cache per-op statements: off=${off.length} (meta reads ${off.filter((s) => META_TABLES.test(s)).length}) on=${on.length} (meta reads ${on.filter((s) => META_TABLES.test(s)).length})`);
    if (process.env.METADATA_CACHE_DUMP) {
      // eslint-disable-next-line no-console
      console.log(['--- off', ...off, '--- on', ...on].map((x) => x.replace(/\s+/g, ' ').slice(0, 110)).join('\n'));
    }
    expect(on.length).toBeLessThan(off.length);
    expect(on.filter((s) => /from public\.data_columns/.test(s)).length).toBe(0);
  });
});
