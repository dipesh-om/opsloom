import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { PlatformAuditExportRunner } from '../../src/modules/platform/audit-export-runner';
import { PLATFORM_EXPORT_RUNNER } from '../../src/modules/platform/audit-export-runner';
import { AUDIT_EXPORT_JOB_LIMITS } from '../../src/modules/workspace/audit-export';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { makePlatformMember, removePlatformMember } from '../support/factories';
import { as } from '../support/http';
import { bodyText } from '../support/stream';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

// SP1-05b (platform side): a platform audit range runs as a background job that is a row, not a queue message. It belongs to the person
// who asked, survives a crash (every step commits with its cursor), is failed by the sweep when it cannot go on, and is audited with counts only.

const FROM = '2018-04-01T00:00:00Z';
const TO = '2018-04-02T00:00:00Z';
const TAG = `sp105b-${randomUUID().slice(0, 8)}`;
const SECRET = `needle-${randomUUID().slice(0, 8)}`;
const body = { from: FROM, to: TO, format: 'jsonl', action: `${TAG}.` };
const JOBS = '/v1/platform/audit/export-jobs';
const LIMITS = { ...AUDIT_EXPORT_JOB_LIMITS };
const RUNNER = { ...PLATFORM_EXPORT_RUNNER };
const ROWS = 450;

const jobRow = async (id: string): Promise<{ status: string; error_code: string | null; seq: number; rows: string; bytes: string; attempts: number }> =>
  (await adminSql<{ status: string; error_code: string | null; seq: number; rows: string; bytes: string; attempts: number }>(
    `select status, error_code, seq, rows::text, bytes::text, attempts from public.platform_audit_export_jobs where id = $1`, [id]))[0];
const parts = async (id: string): Promise<number> => (await adminSql<{ n: number }>(`select count(*)::int as n from public.platform_audit_export_files where job_id = $1`, [id]))[0].n;
const exportActions = async (since: string): Promise<Array<{ action: string; actor_id: string; data: Record<string, unknown> }>> =>
  adminSql(`select action, actor_id, data from public.platform_audit_log where created_at >= $1::timestamptz and action like 'platform.audit.export\\_%' order by created_at, id`, [since]);

describe('[platform-admin] background platform audit export (SP1-05b)', () => {
  let t: TestApp;
  let runner: PlatformAuditExportRunner;
  let db: DbService;
  const asUser = (user: keyof typeof SEED.users) => SEED.users[user];
  /** steps one job to the end, as a driver would */
  const finish = async (id: string, user: keyof typeof SEED.users): Promise<string> => {
    for (let i = 0; i < 100; i++) {
      const r = await runner.step(id, asUser(user));
      if (r !== 'more') return r;
    }
    throw new Error('the job did not finish');
  };
  const request = async (user: keyof typeof SEED.users, over: Record<string, unknown> = {}) => as(user).post(JOBS).send({ ...body, ...over });

  beforeAll(async () => {
    t = await createTestApp();
    runner = t.app.get(PlatformAuditExportRunner, { strict: false });
    db = t.app.get(DbService, { strict: false });
    await adminSql(
      `insert into public.platform_audit_log (actor_id, actor_email, action, target_type, target_id, reason, data, request_id, created_at)
       select $1, 'pat@example.com', $2 || case when g % 2 = 0 then '.created' else '.updated' end, 'thing', 't' || g, null, jsonb_build_object('i', g), $2 || '-' || g,
              '2018-04-01T10:00:00Z'::timestamptz + g * interval '1 second'
         from generate_series(1, $3::int) g`,
      [SEED.users.pat, TAG, ROWS],
    );
    PLATFORM_EXPORT_RUNNER.autoStart = false; // the tests drive the steps themselves
  });
  beforeEach(async () => {
    await adminSql(`delete from public.platform_audit_export_jobs`);
    await makePlatformMember('quinn', 'platform_admin');
  });
  afterEach(() => {
    Object.assign(AUDIT_EXPORT_JOB_LIMITS, LIMITS);
    Object.assign(PLATFORM_EXPORT_RUNNER, RUNNER);
    PLATFORM_EXPORT_RUNNER.autoStart = false;
  });
  afterAll(async () => {
    await adminSql(`delete from public.platform_audit_export_jobs`);
    await t?.close();
  });

  test('a request is accepted, runs in steps, and the download equals the synchronous export (CSV and JSONL)', async () => {
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 1; // 200 rows a step: three steps
    for (const format of ['jsonl', 'csv'] as const) {
      const req = await request('vera', { format });
      expect(req.status).toBe(202);
      expect(req.body).toMatchObject({ status: 'queued', format, rows: 0, filters: 1, errorCode: null });
      const id = req.body.id as string;
      expect(await runner.step(id, asUser('vera'))).toBe('more');
      expect(await jobRow(id)).toMatchObject({ status: 'running', seq: expect.any(Number), rows: '200' });
      expect(await finish(id, 'vera')).toBe('done');
      const done = await as('vera').get(`${JOBS}/${id}`);
      expect(done.body).toMatchObject({ status: 'done', rows: ROWS, errorCode: null });
      expect(Date.parse(done.body.expiresAt) - Date.parse(done.body.finishedAt)).toBeCloseTo(7 * 86_400_000, -4);

      const file = await as('vera').get(`${JOBS}/${id}/download`).buffer(true).parse(bodyText);
      expect(file.status).toBe(200);
      expect(file.headers['content-disposition']).toMatch(new RegExp(`attachment; filename="platform-audit-20180401-20180402\\.${format}"`));
      expect(file.headers['cache-control']).toBe('no-store');
      const sync = await as('vera').get(`/v1/platform/audit/export?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&format=${format}&action=${TAG}.`).buffer(true).parse(bodyText);
      expect(file.body).toBe(sync.body);
      expect(file.body.trimEnd().split(format === 'csv' ? '\r\n' : '\n')).toHaveLength(format === 'csv' ? ROWS + 1 : ROWS);
    }
  });

  test('with the driver on, the request alone takes the job to done in the background', async () => {
    PLATFORM_EXPORT_RUNNER.autoStart = true;
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 1;
    const id = (await request('quinn')).body.id as string;
    let status = 'queued';
    for (let i = 0; i < 100 && status !== 'done'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      status = (await jobRow(id)).status;
    }
    expect(await jobRow(id)).toMatchObject({ status: 'done', rows: String(ROWS), attempts: 0 });
  });

  test('an empty range still produces a file (the CSV header)', async () => {
    const req = await request('pat', { format: 'csv', action: `${TAG}.never` });
    expect(await finish(req.body.id, 'pat')).toBe('done');
    const file = await as('pat').get(`${JOBS}/${req.body.id}/download`).buffer(true).parse(bodyText);
    expect(file.body.split('\r\n')[0]).toBe('id,createdAt,actorId,actorEmail,action,targetType,targetId,workspaceId,workspaceSlug,reason,requestId,data');
    expect(file.body.trimEnd().split('\r\n')).toHaveLength(1);
  });

  test('a job belongs to the person who asked: other staff, owners included, get 404 and an empty list; non-staff get 403', async () => {
    const req = await request('quinn');
    const id = req.body.id as string;
    await finish(id, 'quinn');
    for (const other of ['pat', 'vera'] as const) {
      expect((await as(other).get(`${JOBS}/${id}`)).status).toBe(404);
      expect((await as(other).get(`${JOBS}/${id}/download`)).status).toBe(404);
      expect((await as(other).delete(`${JOBS}/${id}`)).status).toBe(404);
      expect((await as(other).get(JOBS)).body).toEqual([]);
    }
    expect((await as('quinn').get(JOBS)).body.map((j: { id: string }) => j.id)).toEqual([id]);
    expect((await as('alice').get(JOBS)).status).toBe(403);
    expect((await as('alice').post(JOBS).send(body)).status).toBe(403);
    expect((await as('alice').get(`${JOBS}/${id}/download`)).status).toBe(403);
    expect((await as('quinn').get(`${JOBS}/${id}`)).body.status).toBe('done'); // still the requester's
    expect((await as('quinn').get(`${JOBS}/not-a-uuid`)).status).toBe(422);
  });

  test('at most one unfinished job per person: the second request is a 409 naming the first', async () => {
    const first = await request('quinn');
    expect(first.status).toBe(202);
    const second = await request('quinn');
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ code: 'conflict', details: { exportId: first.body.id } });
    expect((await request('vera')).status).toBe(202); // someone else is not blocked
    await finish(first.body.id, 'quinn');
    expect((await request('quinn')).status).toBe(202); // a finished one does not count
  });

  test('a requester who left the platform team: the step is refused, the sweep fails the job (forbidden) and frees its parts', async () => {
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 1;
    const id = (await request('quinn')).body.id as string;
    expect(await runner.step(id, asUser('quinn'))).toBe('more');
    expect(await parts(id)).toBeGreaterThan(0);
    await removePlatformMember('quinn');
    expect(await runner.step(id, asUser('quinn'))).toBe('forbidden');
    expect(await jobRow(id)).toMatchObject({ status: 'running' }); // the refused step changed nothing
    const since = (await adminSql<{ now: string }>(`select clock_timestamp()::text as now`))[0].now;
    await runner.sweep();
    expect(await jobRow(id)).toMatchObject({ status: 'failed', error_code: 'forbidden', seq: 0, bytes: '0' });
    expect(await parts(id)).toBe(0);
    // the sweep's failure is on the platform trail too (no actor: the system)
    expect(await exportActions(since)).toEqual([{ action: 'platform.audit.export_failed', actor_id: null, data: expect.objectContaining({ code: 'forbidden', requested_by: SEED.users.quinn }) }]);
  });

  test('restart safety: a crashed step leaves nothing behind, and the sweep resumes the job from its stored cursor to the same file', async () => {
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 1;
    const id = (await request('quinn')).body.id as string;
    expect(await runner.step(id, asUser('quinn'))).toBe('more');
    const before = await jobRow(id);
    const storedBefore = await parts(id);
    // the second step dies after it stored a part: the whole step rolls back
    const storage = (runner as unknown as { storage: { append: (...a: unknown[]) => Promise<number> } }).storage;
    const real = storage.append.bind(storage);
    let calls = 0;
    const spy = jest.spyOn(storage, 'append').mockImplementation(async (...a) => {
      if (++calls === 2) throw new Error('process died');
      return real(...a);
    });
    await expect(runner.step(id, asUser('quinn'))).rejects.toThrow('process died');
    spy.mockRestore();
    expect(await jobRow(id)).toEqual(before);
    expect(await parts(id)).toBe(storedBefore);

    // nobody drives it; time passes; the sweep hands it back to a driver, which finishes it
    PLATFORM_EXPORT_RUNNER.resumeSeconds = 60;
    expect(await runner.sweep()).toEqual([]); // not stale yet
    await adminSql(`update public.platform_audit_export_jobs set updated_at = now() - interval '2 minutes' where id = $1`, [id]);
    expect(await runner.sweep()).toEqual([id]);
    expect(await jobRow(id)).toMatchObject({ status: 'done', rows: String(ROWS), attempts: 0 });
    const file = await as('quinn').get(`${JOBS}/${id}/download`).buffer(true).parse(bodyText);
    const sync = await as('quinn').get(`/v1/platform/audit/export?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&format=jsonl&action=${TAG}.`).buffer(true).parse(bodyText);
    expect(file.body).toBe(sync.body);
  });

  test('the sweep fails a job nobody touched for the stale time (abandoned) and one that keeps failing (internal), and frees their parts', async () => {
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 1;
    const a = (await request('quinn')).body.id as string;
    await runner.step(a, asUser('quinn'));
    await adminSql(`update public.platform_audit_export_jobs set updated_at = now() - interval '2 hours' where id = $1`, [a]);
    const b = (await request('vera')).body.id as string;
    await runner.step(b, asUser('vera'));
    await adminSql(`update public.platform_audit_export_jobs set updated_at = now() - interval '2 minutes', attempts = $2 where id = $1`, [b, PLATFORM_EXPORT_RUNNER.maxAttempts]);
    const live = (await request('pat')).body.id as string; // untouched but fresh: stays queued
    const since = (await adminSql<{ now: string }>(`select clock_timestamp()::text as now`))[0].now;
    expect(await runner.sweep()).toEqual([]);
    expect((await exportActions(since)).map((r) => [r.action, r.data.code]).sort()).toEqual([['platform.audit.export_failed', 'abandoned'], ['platform.audit.export_failed', 'internal']]);
    expect(await jobRow(a)).toMatchObject({ status: 'failed', error_code: 'abandoned', seq: 0 });
    expect(await jobRow(b)).toMatchObject({ status: 'failed', error_code: 'internal', seq: 0 });
    expect(await parts(a)).toBe(0);
    expect(await parts(b)).toBe(0);
    expect(await jobRow(live)).toMatchObject({ status: 'queued', attempts: 0 });
    expect((await as('quinn').get(`${JOBS}/${a}`)).body).toMatchObject({ status: 'failed', errorCode: 'abandoned' });
  });

  test('the sweep function answers only a transaction with no claims (not a platform user)', async () => {
    const ctx = { actor: { kind: 'user' as const, userId: asUser('pat'), roles: [], attributes: {} }, requestId: 'sweep-denied' };
    await expect(db.withPlatform(ctx, (tx) => sql`select * from private.platform_audit_export_resumable(60, 1800, 5, 10)`.execute(tx))).rejects.toMatchObject({ code: '42501' });
  });

  test('a file over the per-file cap fails the job (file_too_large) and deletes what it stored', async () => {
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 1;
    AUDIT_EXPORT_JOB_LIMITS.maxFileBytes = 3000;
    const id = (await request('quinn')).body.id as string;
    expect(await finish(id, 'quinn')).toBe('failed');
    expect(await jobRow(id)).toMatchObject({ status: 'failed', error_code: 'file_too_large', seq: 0, bytes: '0' });
    expect(await parts(id)).toBe(0);
    expect((await as('quinn').get(`${JOBS}/${id}`)).body).toMatchObject({ status: 'failed', errorCode: 'file_too_large' });
    expect((await as('quinn').get(`${JOBS}/${id}/download`)).status).toBe(404);
  });

  test('the byte total across staff is capped: a step over it fails (quota_exceeded) and a request while full is a 429', async () => {
    const other = (await request('vera')).body.id as string;
    await finish(other, 'vera'); // the next file does not fit next to this one
    const held = Number((await jobRow(other)).bytes);
    expect(held).toBeGreaterThan(0);
    AUDIT_EXPORT_JOB_LIMITS.maxWorkspaceBytes = held + 1000;
    const id = (await request('quinn')).body.id as string;
    expect(await finish(id, 'quinn')).toBe('failed');
    expect(await jobRow(id)).toMatchObject({ status: 'failed', error_code: 'quota_exceeded' });
    expect(await parts(id)).toBe(0);
    AUDIT_EXPORT_JOB_LIMITS.maxWorkspaceBytes = held;
    const full = await request('quinn');
    expect(full.status).toBe(429);
    expect(full.body).toMatchObject({ code: 'quota_exceeded', details: { reason: 'audit_export_storage' } });
  });

  test('an expired file cannot be downloaded (404, reads as expired) and the next request purges its parts', async () => {
    const id = (await request('quinn')).body.id as string;
    await finish(id, 'quinn');
    expect(await parts(id)).toBeGreaterThan(0);
    await adminSql(`update public.platform_audit_export_jobs set expires_at = now() - interval '1 minute' where id = $1`, [id]);
    expect((await as('quinn').get(`${JOBS}/${id}`)).body.status).toBe('expired');
    expect((await as('quinn').get(`${JOBS}/${id}/download`)).status).toBe(404);
    expect((await request('quinn')).status).toBe(202);
    expect(await parts(id)).toBe(0);
  });

  test('cancel deletes the parts and the job is not stepped again; discard of a finished file reads as expired', async () => {
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 1;
    const id = (await request('quinn')).body.id as string;
    await runner.step(id, asUser('quinn'));
    expect(await parts(id)).toBeGreaterThan(0);
    const gone = await as('quinn').delete(`${JOBS}/${id}`);
    expect(gone.status).toBe(200);
    expect(gone.body.status).toBe('cancelled');
    expect(await parts(id)).toBe(0);
    expect(await runner.step(id, asUser('quinn'))).toBe('gone');

    const done = (await request('quinn')).body.id as string;
    await finish(done, 'quinn');
    const discarded = await as('quinn').delete(`${JOBS}/${done}`);
    expect(discarded.body.status).toBe('expired');
    expect(await parts(done)).toBe(0);
    expect((await as('quinn').get(`${JOBS}/${done}/download`)).status).toBe(404);
  });

  test('a download after the requester left the team is refused (403), and the database hides the file from a removed member', async () => {
    const id = (await request('quinn')).body.id as string;
    await finish(id, 'quinn');
    await removePlatformMember('quinn');
    expect((await as('quinn').get(`${JOBS}/${id}/download`)).status).toBe(403);
    const ctx = { actor: { kind: 'user' as const, userId: asUser('quinn'), roles: [], attributes: {} }, requestId: 'removed' };
    const seen = await db.withPlatform(ctx, async (tx) => (await sql<{ n: number }>`select count(*)::int as n from public.platform_audit_export_files where job_id = ${id}::uuid`.execute(tx)).rows[0].n);
    expect(seen).toBe(0);
  });

  test('a request reaps the requester\'s own stale job and the failure is on the trail', async () => {
    const stale = (await request('quinn')).body.id as string;
    await adminSql(`update public.platform_audit_export_jobs set updated_at = now() - interval '2 hours' where id = $1`, [stale]);
    const since = (await adminSql<{ now: string }>(`select clock_timestamp()::text as now`))[0].now;
    const next = await request('quinn');
    expect(next.status).toBe(202);
    expect(await jobRow(stale)).toMatchObject({ status: 'failed', error_code: 'abandoned' });
    expect((await exportActions(since)).map((r) => [r.action, r.actor_id, r.data.code ?? null])).toEqual([
      ['platform.audit.export_failed', SEED.users.quinn, 'abandoned'],
      ['platform.audit.export_requested', SEED.users.quinn, null],
    ]);
  });

  test('a job this process is driving is never leased by the sweep (no attempt is spent on it)', async () => {
    const id = (await request('quinn')).body.id as string;
    await adminSql(`update public.platform_audit_export_jobs set updated_at = now() - interval '5 minutes' where id = $1`, [id]);
    const leased = async (skip: string[]) =>
      (await adminSql<{ id: string }>(`select id from private.platform_audit_export_resumable(60, 1800, 5, 10, $1::uuid[])`, [skip])).map((r) => r.id);
    expect(await leased([id])).toEqual([]);
    expect(await jobRow(id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(await leased([])).toEqual([id]);
    expect(await jobRow(id)).toMatchObject({ attempts: 1 });
  });

  test('removing a member through the API deletes their finished export file at once', async () => {
    await makePlatformMember('dave', 'platform_viewer');
    const id = (await request('dave')).body.id as string;
    await finish(id, 'dave');
    expect(await parts(id)).toBeGreaterThan(0);
    const gone = await as('pat').delete(`/v1/platform/members/${SEED.users.dave}`).send({ reason: 'sp1-05b follow-up check' });
    expect(gone.status).toBeLessThan(300);
    expect(await parts(id)).toBe(0);
    expect((await adminSql<{ ok: boolean }>(`select expires_at <= now() as ok from public.platform_audit_export_jobs where id = $1`, [id]))[0].ok).toBe(true);
    await adminSql(`delete from public.platform_members where user_id = $1`, [SEED.users.dave]);
  });

  test('a job\'s owner and range cannot be rewritten by the app role (column grant)', async () => {
    const id = (await request('quinn')).body.id as string;
    const ctx = { actor: { kind: 'user' as const, userId: asUser('quinn'), roles: [], attributes: {} }, requestId: 'colgrant' };
    await expect(db.withPlatform(ctx, (tx) => sql`update public.platform_audit_export_jobs set requested_by = ${SEED.users.pat}::uuid where id = ${id}::uuid`.execute(tx))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withPlatform(ctx, (tx) => sql`update public.platform_audit_export_jobs set range_from = now() where id = ${id}::uuid`.execute(tx))).rejects.toMatchObject({ code: '42501' });
  });

  test('removing a member fails their unfinished export, so a re-add cannot resume it with missing parts', async () => {
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 1;
    await makePlatformMember('dave', 'platform_viewer');
    const id = (await request('dave')).body.id as string;
    expect(await runner.step(id, asUser('dave'))).toBe('more');
    expect(await parts(id)).toBeGreaterThan(0);
    expect((await as('pat').delete(`/v1/platform/members/${SEED.users.dave}`).send({ reason: 'sp1-05b follow-up check' })).status).toBeLessThan(300);
    await makePlatformMember('dave', 'platform_viewer'); // re-added before any sweep
    expect(await runner.step(id, asUser('dave'))).toBe('gone');
    expect(await jobRow(id)).toMatchObject({ status: 'failed', error_code: 'forbidden', seq: 0 });
    expect(await parts(id)).toBe(0);
    await adminSql(`delete from public.platform_members where user_id = $1`, [SEED.users.dave]);
  });

  test('the runner tells the sweep which jobs it is driving, so a slow step is never leased again', async () => {
    const id = (await request('quinn')).body.id as string;
    let release!: () => void;
    const stepSpy = jest.spyOn(runner, 'step').mockImplementation(() => new Promise((res) => { release = () => res('done'); }));
    try {
      const driving = runner.drive(id, asUser('quinn'));
      await adminSql(`update public.platform_audit_export_jobs set updated_at = now() - interval '5 minutes' where id = $1`, [id]);
      expect(await runner.sweep()).toEqual([]);
      expect(await jobRow(id)).toMatchObject({ attempts: 0 });
      release();
      await driving;
    } finally {
      stepSpy.mockRestore();
    }
  });

  test('every event is on the platform trail with counts only, never a filter value', async () => {
    const since = (await adminSql<{ now: string }>(`select clock_timestamp()::text as now`))[0].now;
    const id = (await request('quinn', { action: `${TAG}.${SECRET}` })).body.id as string;
    await finish(id, 'quinn');
    await as('quinn').get(`${JOBS}/${id}/download`).buffer(true).parse(bodyText);
    await as('quinn').delete(`${JOBS}/${id}`);
    const rows = await exportActions(since);
    expect(rows.map((r) => r.action)).toEqual(['platform.audit.export_requested', 'platform.audit.export_completed', 'platform.audit.export_downloaded', 'platform.audit.export_discarded']);
    expect(new Set(rows.map((r) => r.actor_id))).toEqual(new Set([SEED.users.quinn]));
    expect(rows[0].data).toMatchObject({ from: FROM, to: TO, format: 'jsonl', filters: 1 });
    expect(rows[1].data).toMatchObject({ rows: 0, filters: 1 });
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });
});
