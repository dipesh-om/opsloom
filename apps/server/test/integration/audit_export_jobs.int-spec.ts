import { AUDIT_EXPORT_JOB_LIMITS } from '../../src/modules/workspace/audit-export';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { bodyText } from '../support/stream';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

// SP1-05b (workspace side): a range above the synchronous cap runs as a background job. The file belongs to the person who asked, is
// stored in parts, expires, and every step is audited with counts only.

const FROM = '2020-01-01T00:00:00Z';
const TO = '2020-01-02T00:00:00Z';
const body = { from: FROM, to: TO, format: 'jsonl' };
const jobs = (ws: string): string => `/v1/workspaces/${ws}/audit/export-jobs`;
const LIMITS = { ...AUDIT_EXPORT_JOB_LIMITS };

async function seedRows(ws: string, n: number): Promise<void> {
  await adminSql(
    `insert into public.audit_log (workspace_id, actor_id, action, target_type, target_id, data, request_id, created_at)
     select $1, $2, case when g % 2 = 0 then 'thing.created' else 'thing.updated' end, 'thing', 't' || g, jsonb_build_object('i', g), 'job-' || g,
            '2020-01-01T10:00:00Z'::timestamptz + g * interval '1 second'
       from generate_series(1, $3::int) g`,
    [ws, SEED.users.alice, n],
  );
}

async function auditActions(ws: string): Promise<string[]> {
  const r = await adminSql<{ action: string }>(`select action from public.audit_log where workspace_id = $1 and action like 'audit.export%' order by created_at, id`, [ws]);
  return r.map((x) => x.action);
}

describe('[tenancy] background audit export (SP1-05b)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterEach(() => {
    Object.assign(AUDIT_EXPORT_JOB_LIMITS, LIMITS);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a request is accepted, the job runs in slices, and the download equals the synchronous export', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 1100);
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 1; // 500 rows a message: three messages
    const req = await as('alice').post(jobs(ws.id)).send(body);
    expect(req.status).toBe(202);
    expect(req.body).toMatchObject({ status: 'queued', format: 'jsonl', rows: 0, filters: 0, errorCode: null });
    const id = req.body.id as string;

    expect(await drainQueue('wb_maintenance')).toBeGreaterThanOrEqual(3);
    const done = await as('alice').get(`${jobs(ws.id)}/${id}`);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: 'done', rows: 1100, errorCode: null });
    expect(done.body.bytes).toBeGreaterThan(0);
    expect(Date.parse(done.body.expiresAt) - Date.parse(done.body.finishedAt)).toBeCloseTo(7 * 86_400_000, -4);

    const file = await as('alice').get(`${jobs(ws.id)}/${id}/download`).buffer(true).parse(bodyText);
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).toMatch(/attachment; filename="workspace-audit-20200101-20200102\.jsonl"/);
    expect(file.headers['cache-control']).toBe('no-store');
    const sync = await as('alice').get(`/v1/workspaces/${ws.id}/audit/export?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&format=jsonl`).buffer(true).parse(bodyText);
    expect(file.body).toBe(sync.body);
    expect(file.body.trimEnd().split('\n')).toHaveLength(1100);
    expect(Buffer.byteLength(file.body)).toBe(done.body.bytes);
  });

  test('a CSV job has one header and an empty range still gets it', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 3);
    const a = await as('alice').post(jobs(ws.id)).send({ ...body, format: 'csv' });
    await drainQueue('wb_maintenance');
    const csv = await as('alice').get(`${jobs(ws.id)}/${a.body.id}/download`).buffer(true).parse(bodyText);
    expect(csv.body.trimEnd().split('\r\n')).toHaveLength(4);
    expect(csv.body.startsWith('id,createdAt,actorId,action')).toBe(true);
    const b = await as('alice').post(jobs(ws.id)).send({ from: '2001-01-01T00:00:00Z', to: '2001-01-02T00:00:00Z', format: 'csv' });
    await drainQueue('wb_maintenance');
    const empty = await as('alice').get(`${jobs(ws.id)}/${b.body.id}/download`).buffer(true).parse(bodyText);
    expect(empty.body.trimEnd().split('\r\n')).toHaveLength(1);
    expect(empty.body.startsWith('id,createdAt')).toBe(true);
  });

  test('[access] the job and its file are private to the requester: administrators and other members get a 404', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin', carol: 'member' });
    await seedRows(ws.id, 2);
    await grantPermissionRole(ws.id, 'carol', 'auditor', ['view_audit', 'export_data']);
    const req = await as('alice').post(jobs(ws.id)).send(body);
    await drainQueue('wb_maintenance');
    for (const user of ['bob', 'carol'] as const) {
      const got = await as(user).get(`${jobs(ws.id)}/${req.body.id}`);
      const file = await as(user).get(`${jobs(ws.id)}/${req.body.id}/download`);
      const del = await as(user).delete(`${jobs(ws.id)}/${req.body.id}`);
      expect([user, got.status, file.status, del.status]).toEqual([user, 404, 404, 404]);
      expect((await as(user).get(jobs(ws.id))).body).toEqual([]);
    }
    expect((await as('alice').get(jobs(ws.id))).body).toHaveLength(1);
    // the parts exist; the database-level owner rule is pinned in db/tests/audit_export_jobs.test.sql
    expect((await adminSql(`select 1 from public.audit_export_files where workspace_id = $1`, [ws.id])).length).toBeGreaterThan(0);
  });

  test('[access] every route needs view_audit and export_data, on every call', async () => {
    const ws = await makeWorkspace('alice', { bob: 'member', dave: 'member', erin: 'member' });
    await seedRows(ws.id, 2);
    await grantPermissionRole(ws.id, 'bob', 'only_export', ['export_data']);
    await grantPermissionRole(ws.id, 'dave', 'only_audit', ['view_audit']);
    for (const user of ['bob', 'dave', 'erin'] as const) {
      expect([user, (await as(user).post(jobs(ws.id)).send(body)).status]).toEqual([user, 403]);
      expect([user, (await as(user).get(jobs(ws.id))).status]).toEqual([user, 403]);
    }
    expect(await adminSql(`select 1 from public.audit_export_jobs where workspace_id = $1`, [ws.id])).toHaveLength(0);
    // a person who loses the permission loses a file that already exists
    await grantPermissionRole(ws.id, 'bob', 'auditor', ['view_audit']);
    const req = await as('bob').post(jobs(ws.id)).send(body);
    expect(req.status).toBe(202);
    await drainQueue('wb_maintenance');
    expect((await as('bob').get(`${jobs(ws.id)}/${req.body.id}/download`)).status).toBe(200);
    await adminSql(`update public.workspace_members set role_keys = '{}' where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.bob]);
    expect((await as('bob').get(`${jobs(ws.id)}/${req.body.id}/download`)).status).toBe(403);
    expect((await as('bob').get(`${jobs(ws.id)}/${req.body.id}`)).status).toBe(403);
  });

  test('[security] permission lost between the request and the run: the job fails as forbidden, stores nothing and says so on the trail', async () => {
    const ws = await makeWorkspace('alice', { bob: 'member' });
    await seedRows(ws.id, 5);
    await grantPermissionRole(ws.id, 'bob', 'auditor', ['view_audit', 'export_data']);
    const req = await as('bob').post(jobs(ws.id)).send(body);
    expect(req.status).toBe(202);
    await adminSql(`update public.workspace_members set role_keys = '{}' where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.bob]);
    await drainQueue('wb_maintenance');
    const row = (await adminSql<{ status: string; error_code: string; bytes: string }>(`select status, error_code, bytes::text from public.audit_export_jobs where id = $1`, [req.body.id]))[0];
    expect(row).toMatchObject({ status: 'failed', error_code: 'forbidden', bytes: '0' });
    expect(await adminSql(`select 1 from public.audit_export_files where job_id = $1`, [req.body.id])).toHaveLength(0);
    expect(await auditActions(ws.id)).toEqual(['audit.export_requested', 'audit.export_failed']);
  });

  test('one unfinished export per person: a second request is a 409 naming the first; cancelling frees the slot and the stale message does nothing', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin' });
    await seedRows(ws.id, 2);
    const first = await as('alice').post(jobs(ws.id)).send(body);
    const second = await as('alice').post(jobs(ws.id)).send(body);
    expect([second.status, second.body.code, second.body.details.exportId]).toEqual([409, 'conflict', first.body.id]);
    expect((await as('bob').post(jobs(ws.id)).send(body)).status).toBe(202); // the limit is per person
    const cancelled = await as('alice').delete(`${jobs(ws.id)}/${first.body.id}`);
    expect(cancelled.body.status).toBe('cancelled');
    await drainQueue('wb_maintenance');
    expect((await as('alice').get(`${jobs(ws.id)}/${first.body.id}`)).body).toMatchObject({ status: 'cancelled', rows: 0 });
    expect((await as('alice').post(jobs(ws.id)).send(body)).status).toBe(202);
  });

  test('[security] a file over the size limit fails the job with file_too_large and deletes what was stored', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 300);
    AUDIT_EXPORT_JOB_LIMITS.maxFileBytes = 10_000;
    const req = await as('alice').post(jobs(ws.id)).send(body);
    await drainQueue('wb_maintenance');
    const st = await as('alice').get(`${jobs(ws.id)}/${req.body.id}`);
    expect(st.body).toMatchObject({ status: 'failed', errorCode: 'file_too_large', bytes: 0 });
    expect(await adminSql(`select 1 from public.audit_export_files where job_id = $1`, [req.body.id])).toHaveLength(0);
    expect((await as('alice').get(`${jobs(ws.id)}/${req.body.id}/download`)).status).toBe(404);
  });

  test('[security] the workspace holds a bounded amount of finished exports: over it a request is refused, and a running job stops', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin' });
    await seedRows(ws.id, 300);
    const first = await as('alice').post(jobs(ws.id)).send(body);
    await drainQueue('wb_maintenance');
    const held = (await as('alice').get(`${jobs(ws.id)}/${first.body.id}`)).body.bytes as number;
    expect(held).toBeGreaterThan(0);
    AUDIT_EXPORT_JOB_LIMITS.maxWorkspaceBytes = held + 100; // room for the first file only
    const refusedAtRequest = await as('bob').post(jobs(ws.id)).send(body);
    expect(refusedAtRequest.status).toBe(202); // 100 bytes left: accepted, but it cannot fit
    await drainQueue('wb_maintenance');
    expect((await as('bob').get(`${jobs(ws.id)}/${refusedAtRequest.body.id}`)).body).toMatchObject({ status: 'failed', errorCode: 'quota_exceeded' });
    AUDIT_EXPORT_JOB_LIMITS.maxWorkspaceBytes = held;
    const full = await as('bob').post(jobs(ws.id)).send(body);
    expect([full.status, full.body.code]).toEqual([429, 'quota_exceeded']);
    // discarding the first file frees the room
    expect((await as('alice').delete(`${jobs(ws.id)}/${first.body.id}`)).body.status).toBe('expired');
    expect((await as('bob').post(jobs(ws.id)).send(body)).status).toBe(202);
  });

  test('a finished export expires: it reads as expired and the download is gone', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 3);
    const req = await as('alice').post(jobs(ws.id)).send(body);
    await drainQueue('wb_maintenance');
    await adminSql(`update public.audit_export_jobs set expires_at = now() - interval '1 second' where id = $1`, [req.body.id]);
    expect((await as('alice').get(`${jobs(ws.id)}/${req.body.id}`)).body.status).toBe('expired');
    expect((await as('alice').get(`${jobs(ws.id)}/${req.body.id}/download`)).status).toBe(404);
    // an expired file no longer counts against the workspace
    const bytes = (await adminSql<{ n: string }>(`select private.audit_export_stored_bytes($1)::text n`, [ws.id]))[0].n;
    expect(bytes).toBe('0');
  });

  test('an unfinished job nobody touched is reported as abandoned and frees the slot', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 3);
    const req = await as('alice').post(jobs(ws.id)).send(body);
    await adminSql(`update public.audit_export_jobs set updated_at = now() - interval '2 hours' where id = $1`, [req.body.id]);
    expect((await as('alice').get(`${jobs(ws.id)}/${req.body.id}`)).body).toMatchObject({ status: 'failed', errorCode: 'abandoned' });
    expect((await as('alice').post(jobs(ws.id)).send(body)).status).toBe(202);
    expect((await adminSql<{ status: string; error_code: string }>(`select status, error_code from public.audit_export_jobs where id = $1`, [req.body.id]))[0]).toEqual({ status: 'failed', error_code: 'abandoned' });
    // the reap is on the workspace trail (counts only), then the new request
    expect(await auditActions(ws.id)).toEqual(['audit.export_requested', 'audit.export_failed', 'audit.export_requested']);
  });

  test('[security] the trail holds counts and the range, never a filter value, and a download is on it before the file leaves', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 4);
    const req = await as('alice').post(jobs(ws.id)).send({ ...body, actor: SEED.users.alice, target: 't2' });
    await drainQueue('wb_maintenance');
    await as('alice').get(`${jobs(ws.id)}/${req.body.id}/download`).buffer(true).parse(bodyText);
    expect(await auditActions(ws.id)).toEqual(['audit.export_requested', 'audit.export_completed', 'audit.export_downloaded']);
    const rows = await adminSql<{ data: Record<string, unknown>; actor_id: string; target_id: string }>(
      `select data, actor_id, target_id from public.audit_log where workspace_id = $1 and action like 'audit.export_%' order by created_at, id`,
      [ws.id],
    );
    expect(rows.every((r) => r.actor_id === SEED.users.alice && r.target_id === req.body.id)).toBe(true);
    expect(rows[0].data).toMatchObject({ format: 'jsonl', filters: 2, rows: 1 });
    expect(rows[1].data).toMatchObject({ rows: 1, filters: 2 });
    const all = JSON.stringify(rows.map((r) => r.data));
    expect(all).not.toContain('t2');
    expect(all).not.toContain(SEED.users.alice);
  });

  test('a request needs a range, and a stranger to the workspace gets a 404', async () => {
    const ws = await makeWorkspace('alice');
    expect((await as('alice').post(jobs(ws.id)).send({ format: 'csv' })).status).toBe(422);
    expect((await as('alice').post(jobs(ws.id)).send({ from: TO, to: FROM })).status).toBe(422);
    expect((await as('erin').post(jobs(ws.id)).send(body)).status).toBe(404);
  });

  test('[security] expired and dead exports leave no stored parts: the next request in the workspace purges them, whoever asked', async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin' });
    await seedRows(ws.id, 3);
    const a = await as('alice').post(jobs(ws.id)).send(body);
    await drainQueue('wb_maintenance');
    expect((await adminSql(`select 1 from public.audit_export_files where job_id = $1`, [a.body.id])).length).toBeGreaterThan(0);
    await adminSql(`update public.audit_export_jobs set expires_at = now() - interval '1 second' where id = $1`, [a.body.id]);
    expect((await adminSql(`select 1 from public.audit_export_files where job_id = $1`, [a.body.id])).length).toBeGreaterThan(0); // nothing deletes by itself
    expect((await as('bob').post(jobs(ws.id)).send(body)).status).toBe(202); // another person's request does
    expect(await adminSql(`select 1 from public.audit_export_files where job_id = $1`, [a.body.id])).toHaveLength(0);
    expect((await as('alice').get(`${jobs(ws.id)}/${a.body.id}`)).body.status).toBe('expired');
    // the purge is idempotent and touches only this workspace's exports that are over
    const other = await makeWorkspace('alice');
    await seedRows(other.id, 2);
    const live = await as('alice').post(jobs(other.id)).send(body);
    await drainQueue('wb_maintenance');
    expect((await as('alice').post(jobs(ws.id)).send(body)).status).toBe(202);
    expect((await adminSql(`select 1 from public.audit_export_files where job_id = $1`, [live.body.id])).length).toBeGreaterThan(0);
  });

  test('a malformed export id is refused, not looked up', async () => {
    const ws = await makeWorkspace('alice');
    for (const path of ['nope', 'nope/download']) expect([path, (await as('alice').get(`${jobs(ws.id)}/${path}`)).status]).toEqual([path, 422]);
    expect((await as('alice').delete(`${jobs(ws.id)}/nope`)).status).toBe(422);
  });

  test('[security] a file discarded while it is being downloaded does not end as a complete 200', async () => {
    const ws = await makeWorkspace('alice');
    await seedRows(ws.id, 1100);
    AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage = 3;
    const req = await as('alice').post(jobs(ws.id)).send(body);
    await drainQueue('wb_maintenance');
    // the parts are gone by the time the stream reads them (the discard that races a download, made deterministic)
    await adminSql(`delete from public.audit_export_files where job_id = $1 and seq > 3`, [req.body.id]);
    const r = await as('alice').get(`${jobs(ws.id)}/${req.body.id}/download`).buffer(true).parse(bodyText).then(
      (x) => ({ failed: false, status: x.status }),
      () => ({ failed: true, status: 0 }),
    );
    expect(r.failed).toBe(true);
  });
});
