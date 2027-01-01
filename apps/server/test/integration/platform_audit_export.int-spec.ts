import { randomUUID } from 'node:crypto';
import { AUDIT_EXPORT_LIMITS } from '../../src/modules/workspace/audit-export';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { as } from '../support/http';
import { bodyText } from '../support/stream';
import { SEED } from '../support/tokens';

jest.setTimeout(60_000);

// SP1-05 (platform side): the export of a filtered range equals the viewer rows; non-staff are refused; the export is audited.

const FROM = '2019-03-01T00:00:00Z';
const TO = '2019-03-02T00:00:00Z';
const range = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}`;
const TAG = `sp105-${randomUUID().slice(0, 8)}`;

describe('[platform-admin] platform audit export', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    for (let i = 0; i < 12; i++) {
      await adminSql(
        `insert into public.platform_audit_log (actor_id, actor_email, action, target_type, target_id, reason, data, request_id, created_at)
         values ($1, 'pat@example.com', $2, 'thing', $3, null, $4::jsonb, $5, $6::timestamptz)`,
        [SEED.users.pat, i === 0 ? '=cmd.run' : i % 2 ? `${TAG}.updated` : `${TAG}.created`, `t${i}`, JSON.stringify({ i }), `${TAG}-${i}`, `2019-03-01T${String(10 + (i % 10)).padStart(2, '0')}:00:00.${String(i).padStart(3, '0')}Z`],
      );
    }
  });
  afterAll(async () => {
    await adminSql(`delete from public.platform_audit_log where request_id like $1 or action in ('platform.audit.exported', 'platform.audit.export_refused')`, [`${TAG}-%`]).catch(() => undefined);
    await t?.close();
  });

  test('the export of a range equals the viewer rows in the same order, as CSV and JSONL (a viewer role can export)', async () => {
    const viewer: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await as('vera').get(`/v1/platform/audit?action=${TAG}.&limit=5${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`);
      expect(r.status).toBe(200);
      viewer.push(...r.body.items.filter((i: { createdAt: string }) => i.createdAt.startsWith('2019-03-01')).map((i: { id: string }) => i.id));
      cursor = r.body.nextCursor ?? undefined;
    } while (cursor);
    expect(viewer).toHaveLength(11);

    const csv = await as('vera').get(`/v1/platform/audit/export?${range}&action=${TAG}.`).buffer(true).parse(bodyText);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-disposition']).toMatch(/platform-audit-20190301-20190302\.csv/);
    expect(csv.body.trimEnd().split('\r\n').slice(1).map((l: string) => l.split(',')[0])).toEqual(viewer);
    const all = await as('vera').get(`/v1/platform/audit/export?${range}`).buffer(true).parse(bodyText);
    expect(all.body).toContain("'=cmd.run"); // formula guard

    const jsonl = await as('vera').get(`/v1/platform/audit/export?${range}&action=${TAG}.&format=jsonl`).buffer(true).parse(bodyText);
    expect(jsonl.body.trimEnd().split('\n').map((l: string) => JSON.parse(l).id)).toEqual(viewer);
  });

  test('the filters apply, the range is required, and non-staff are refused', async () => {
    const r = await as('vera').get(`/v1/platform/audit/export?${range}&action=${TAG}.&format=jsonl`).buffer(true).parse(bodyText);
    expect(r.body.trimEnd().split('\n')).toHaveLength(11);
    expect((await as('vera').get('/v1/platform/audit/export')).status).toBe(422);
    const denied = await as('alice').get(`/v1/platform/audit/export?${range}`);
    expect([denied.status, denied.body.code]).toEqual([403, 'not_platform_member']);
  });

  test('the export is audited as platform.audit.exported with counts and range, not filter values', async () => {
    const since = (await adminSql<{ s: string }>(`select clock_timestamp()::text as s`))[0].s;
    expect((await as('vera').get(`/v1/platform/audit/export?${range}&action=${TAG}.`)).status).toBe(200);
    const rows = await adminSql<{ actor_id: string; data: Record<string, unknown> }>(
      `select actor_id, data from public.platform_audit_log where action = 'platform.audit.exported' and created_at >= $1::timestamptz`,
      [since],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].actor_id).toBe(SEED.users.vera);
    expect(rows[0].data).toMatchObject({ format: 'csv', rows: 11 });
    expect(JSON.stringify(rows[0].data)).not.toContain(TAG);
  });

  describe('the synchronous cap (SP1-05a)', () => {
    const ORIGINAL = AUDIT_EXPORT_LIMITS.syncMaxRows;
    afterEach(() => {
      AUDIT_EXPORT_LIMITS.syncMaxRows = ORIGINAL;
    });

    test('[platform-admin] a range over the cap is refused before any byte and audited as platform.audit.export_refused; exactly the cap is served', async () => {
      const since = (await adminSql<{ s: string }>(`select clock_timestamp()::text as s`))[0].s;
      AUDIT_EXPORT_LIMITS.syncMaxRows = 10; // 11 rows carry the tag
      const r = await as('vera').get(`/v1/platform/audit/export?${range}&action=${TAG}.&format=jsonl`);
      expect(r.status).toBe(422);
      expect(r.body.message).toMatch(/More than 10 rows match: narrow the date range/);
      const refused = await adminSql<{ actor_id: string; data: Record<string, unknown> }>(
        `select actor_id, data from public.platform_audit_log where action = 'platform.audit.export_refused' and created_at >= $1::timestamptz`,
        [since],
      );
      expect(refused).toHaveLength(1);
      expect(refused[0].actor_id).toBe(SEED.users.vera);
      expect(refused[0].data).toMatchObject({ reason: 'too_many_rows', max: 10, format: 'jsonl', filters: 1 });
      expect(JSON.stringify(refused[0].data)).not.toContain(TAG);
      expect(await adminSql(`select 1 from public.platform_audit_log where action = 'platform.audit.exported' and created_at >= $1::timestamptz`, [since])).toHaveLength(0);
      AUDIT_EXPORT_LIMITS.syncMaxRows = 11;
      const ok = await as('vera').get(`/v1/platform/audit/export?${range}&action=${TAG}.&format=jsonl`).buffer(true).parse(bodyText);
      expect([ok.status, ok.body.trimEnd().split('\n')]).toEqual([200, expect.any(Array)]);
      expect(ok.body.trimEnd().split('\n')).toHaveLength(11);
    });

    test('[platform-admin] non-staff get the permission answer, not a size answer', async () => {
      AUDIT_EXPORT_LIMITS.syncMaxRows = 1;
      const denied = await as('alice').get(`/v1/platform/audit/export?${range}`);
      expect([denied.status, denied.body.code]).toEqual([403, 'not_platform_member']);
    });
  });
});
