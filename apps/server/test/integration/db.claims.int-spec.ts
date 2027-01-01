import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import { Pool } from 'pg';
import type { Actor } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { DdlPool } from '../../src/db/ddl-pool';
import { warmUpPool } from '../support/db';
import { SEED } from '../support/tokens';

/** These tests never run DDL: a DdlPool whose connect fails loudly if withDdl were used. */
const NO_DDL = new DdlPool(
  { DATABASE_URL_DDL: 'postgresql://unused@127.0.0.1:5432/postgres' },
  { pool: { connect: () => Promise.reject(new Error('no DDL in this test')), end: async () => undefined } },
);

// Each suite uses a dedicated pool of size 1 (not the app's), so every transaction below reuses the same client
// connection. Each iteration runs a claimed transaction through DbService, then a bare transaction on the same client,
// and reads `pg_backend_pid()` in both: the bare one must see no tenant rows and none of the claimed one's settings.
// The check is only meaningful when both ran on the same Postgres backend, so the test asserts that too.
const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} };
const ITERATIONS = 20;

interface Probe {
  pid: number;
  claims: string | null;
  actor: string | null;
  requestId: string | null;
  currentUser: string;
}

const countMembers = async (tx: Transaction<unknown>): Promise<number> =>
  Number((await sql<{ n: string }>`select count(*) n from public.workspace_members`.execute(tx)).rows[0].n);

// Settings only: a bare wb_service session (NOINHERIT) has no table privileges of its own.
const probe = async (tx: Transaction<unknown>): Promise<Probe> => {
  const r = (
    await sql<{ pid: number; claims: string | null; actor: string | null; request_id: string | null; current_user: string }>`
      select pg_backend_pid() pid,
             current_setting('request.jwt.claims', true) claims,
             current_setting('wb.actor', true) actor,
             current_setting('wb.request_id', true) request_id,
             current_user::text current_user`.execute(tx)
  ).rows[0];
  return { pid: r.pid, claims: r.claims, actor: r.actor, requestId: r.request_id, currentUser: r.current_user };
};

// After a `set local` of a custom setting, the session keeps the (now empty) placeholder: '' or null both mean "unset".
const unset = (v: string | null): boolean => v === null || v === '';

interface LoopResult {
  sameBackend: number;
  claimed: Probe[];
  claimedMembers: number[];
  bare: Probe[];
  bareAsWbApp: number[];
}

async function claimLoop(pool: Pool): Promise<LoopResult> {
  const db = new DbService(pool, NO_DDL);
  const raw = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
  const out: LoopResult = { sameBackend: 0, claimed: [], claimedMembers: [], bare: [], bareAsWbApp: [] };
  for (let i = 0; i < ITERATIONS; i++) {
    const claimed = await db.withUser(alice, `req-${i}`, async (tx) => ({
      p: await probe(tx as Transaction<unknown>),
      n: await countMembers(tx as Transaction<unknown>),
    }));
    const bare = await raw.transaction().execute(async (tx) => {
      const p = await probe(tx);
      await sql`set local role wb_app`.execute(tx); // no claims: the tenant wall must hide everything
      return { p, n: await countMembers(tx) };
    });
    out.claimed.push(claimed.p);
    out.claimedMembers.push(claimed.n);
    out.bare.push(bare.p);
    out.bareAsWbApp.push(bare.n);
    if (claimed.p.pid === bare.p.pid) out.sameBackend++;
  }
  return out;
}

function expectNoLeak(r: LoopResult): void {
  for (const n of r.claimedMembers) expect(n).toBeGreaterThan(0);
  for (const c of r.claimed) {
    expect(c.currentUser).toBe('wb_app');
    expect(c.actor).toBe(SEED.users.alice);
  }
  for (const b of r.bare) {
    expect(b.currentUser).toBe('wb_service'); // role did not leak
    expect(unset(b.claims)).toBe(true);
    expect(unset(b.actor)).toBe(true);
    expect(unset(b.requestId)).toBe(true);
  }
  expect(r.bareAsWbApp).toEqual(Array(ITERATIONS).fill(0));
}

interface QueueLoopResult {
  sameBackend: number;
  claimedMembers: number[];
  queue: Probe[];
  queueMembers: number[];
  queueJobsVisible: boolean[];
  after: Probe[];
}

// withQueue (N-1): wb_app with claims '{}' right after a claimed transaction on the same client. It must see the queue_outbox
// table (tenant_wall: zero rows) but zero tenant rows, carry none of the user's settings, and leave nothing behind for the next transaction.
async function queueLoop(pool: Pool): Promise<QueueLoopResult> {
  const db = new DbService(pool, NO_DDL);
  const raw = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
  const out: QueueLoopResult = { sameBackend: 0, claimedMembers: [], queue: [], queueMembers: [], queueJobsVisible: [], after: [] };
  for (let i = 0; i < ITERATIONS; i++) {
    const claimed = await db.withUser(alice, `req-u-${i}`, async (tx) => ({
      p: await probe(tx as Transaction<unknown>),
      n: await countMembers(tx as Transaction<unknown>),
    }));
    const q = await db.withQueue(`req-q-${i}`, async (tx) => {
      const t = tx as Transaction<unknown>;
      const p = await probe(t);
      const n = await countMembers(t);
      const jobs = await sql<{ n: string }>`select count(*) n from public.queue_outbox`.execute(t);
      return { p, n, jobsVisible: Number.isInteger(Number(jobs.rows[0].n)) };
    });
    const after = await raw.transaction().execute((tx) => probe(tx));
    out.claimedMembers.push(claimed.n);
    out.queue.push(q.p);
    out.queueMembers.push(q.n);
    out.queueJobsVisible.push(q.jobsVisible);
    out.after.push(after);
    if (claimed.p.pid === q.p.pid) out.sameBackend++;
  }
  return out;
}

function expectQueueNoLeak(r: QueueLoopResult): void {
  for (const n of r.claimedMembers) expect(n).toBeGreaterThan(0);
  r.queue.forEach((q, i) => {
    expect(q.currentUser).toBe('wb_app');
    expect(JSON.parse(q.claims ?? 'null')).toEqual({});
    expect(unset(q.actor)).toBe(true);
    expect(q.requestId).toBe(`req-q-${i}`);
  });
  expect(r.queueMembers).toEqual(Array(ITERATIONS).fill(0));
  expect(r.queueJobsVisible).toEqual(Array(ITERATIONS).fill(true));
  for (const a of r.after) {
    expect(a.currentUser).toBe('wb_service'); // role did not leak
    expect(unset(a.claims)).toBe(true);
    expect(unset(a.requestId)).toBe(true);
  }
}

// A session-mode connection for wb_service (one client = one backend for its lifetime): the DATABASE_URL_ADMIN
// host/port (the session pooler or Postgres itself) with DATABASE_URL's wb_service user and password. The pooler
// tenant suffix follows the admin URL: `postgres.wb` → `wb_service.wb` (Supavisor session port), `postgres` →
// `wb_service` (direct Postgres, where `wb_service.pooler-dev` is not a role).
function sessionUrl(): string | null {
  const admin = process.env.DATABASE_URL_ADMIN;
  const app = process.env.DATABASE_URL;
  if (!admin || !app) return null;
  const a = new URL(admin);
  const u = new URL(app);
  const dot = a.username.indexOf('.');
  a.username = u.username.split('.')[0] + (dot >= 0 ? a.username.slice(dot) : '');
  a.password = u.password;
  return a.toString();
}

describe('[platform] pooled transactions never leak claims', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, application_name: 'wb-test-claims' });
    await warmUpPool(pool);
  });
  afterAll(() => pool?.end());

  test('through DATABASE_URL: a bare transaction after a claimed one sees no tenant rows, claims, settings or role', async () => {
    const r = await claimLoop(pool);
    expectNoLeak(r);
    // A transaction pooler may hand the two transactions of an iteration to different backends, in which case that
    // iteration proves nothing. Require that some did share one; the session-mode suite below requires all of them.
    expect(r.sameBackend).toBeGreaterThan(0);
  });

  test('[platform] withQueue sees queue tables but zero tenant rows, also after a claimed transaction', async () => {
    const r = await queueLoop(pool);
    expectQueueNoLeak(r);
    expect(r.sameBackend).toBeGreaterThan(0);
  });

  test('withWorker(acme) sees Acme rows and no Globex rows', async () => {
    const db = new DbService(pool, NO_DDL);
    const ids = await db.withWorker(SEED.ws.acme, 'r', async (tx) =>
      (await sql<{ id: string }>`select distinct workspace_id id from public.workspace_members order by 1`.execute(tx)).rows.map((x) => x.id),
    );
    expect(ids).toEqual([SEED.ws.acme]);
  });
});

const SESSION_URL = sessionUrl();
const describeSession = SESSION_URL ? describe : describe.skip;
if (!SESSION_URL) {
  console.warn('[platform] session-mode claims test skipped: needs DATABASE_URL_ADMIN (session host) and DATABASE_URL (wb_service credentials)');
}

describeSession('[platform] session connection: both transactions share one backend and nothing leaks', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: SESSION_URL!, max: 1, application_name: 'wb-test-claims-session' });
    await warmUpPool(pool);
  });
  afterAll(() => pool?.end());

  test('every iteration runs the claimed and the bare transaction on the same backend, and the bare one sees nothing', async () => {
    const r = await claimLoop(pool);
    expect(r.sameBackend).toBe(ITERATIONS);
    expect(new Set([...r.claimed, ...r.bare].map((p) => p.pid)).size).toBe(1);
    expectNoLeak(r);
  });

  test('withQueue after a claimed transaction on the same backend sees zero tenant rows and leaks nothing', async () => {
    const r = await queueLoop(pool);
    expect(r.sameBackend).toBe(ITERATIONS);
    expectQueueNoLeak(r);
  });
});
