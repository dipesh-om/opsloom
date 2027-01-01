// #367 follow-up: a multi-chunk report export whose second chunk fails aborts cleanly. Fictional data only (a generated series).
import { get as httpGet, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PlatformError } from '../../src/common/errors';
import { ReportReader } from '../../src/modules/reports/report-reader';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, setGrant } from '../support/factories';
import { as } from '../support/http';
import { tokenFor } from '../support/tokens';
import { parseCsv } from '../support/csv-parse';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

const ROWS = 1200; // three batches of 500 (EXPORT_BATCH)

describe('[reports] export: a failing later chunk aborts the export cleanly', () => {
  let t: TestApp;
  let fx: ReportFixture;
  let rep: string;
  let scopedRep: string;

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { carol: 'member' });
    rep = await fx.makeReport('big_export', {
      select: `select ('K' || lpad(g::text, 5, '0'))::text as hub, 'A'::text as grade, 1::bigint as n from generate_series(1, ${ROWS}) g`,
    });
    await grantReport(fx.ws, rep, 'alice', ['view', 'export']);
    // a second report for a row-scoped reader: grade is the scope dimension, every row is in grade A
    await grantPermissionRole(fx.ws, 'carol', 'viewer', ['export_data']);
    scopedRep = await fx.makeReport('big_scoped', {
      select: `select ('K' || lpad(g::text, 5, '0'))::text as hub, 'A'::text as grade, 1::bigint as n from generate_series(1, ${ROWS}) g`,
      definition: (col, tableId) => ({
        version: 1,
        source: { kind: 'table', tableId },
        joins: [],
        filters: [],
        dimensions: [
          { key: 'hub', label: 'Hub', ref: col('hub') },
          { key: 'grade', label: 'Grade', ref: col('grade'), scope: true },
        ],
        measures: [{ key: 'n', label: 'N', fn: 'count' }],
      }),
    });
    await grantReport(fx.ws, scopedRep, 'viewer', ['view', 'export']);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** Reads the whole body over a plain socket and says whether the stream ended normally; a destroyed response is `complete: false`, never a throw. */
  const exportCsv = async (who: 'alice' | 'carol' = 'alice', id: string = rep): Promise<{ status: number; complete: boolean; text: string }> => {
    const server = t.app.getHttpServer() as Server;
    if (!server.listening) await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const token = await tokenFor(who);
    return new Promise((resolve) => {
      const req = httpGet({ host: '127.0.0.1', port, path: `/v1/reports/${id}/export`, headers: { authorization: `Bearer ${token}` } }, (res) => {
        let data = '';
        let done = false;
        const finish = (complete: boolean) => {
          if (!done) {
            done = true;
            resolve({ status: res.statusCode ?? 0, complete, text: data });
          }
        };
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => finish(true));
        res.on('aborted', () => finish(false));
        res.on('error', () => finish(false));
        res.on('close', () => finish(res.complete));
      });
      req.on('error', () => resolve({ status: 0, complete: false, text: '' }));
    });
  };
  const audits = (id: string = rep) =>
    adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'export.report' and target_id = $2 order by created_at`, [fx.ws, id]);

  test('the second chunk fails: the stream is cut after the first batch, the incomplete export is audited once with counts only, and a later export is whole', async () => {
    const reader = t.app.get(ReportReader);
    const spy = jest.spyOn(reader, 'reauthorize').mockRejectedValueOnce(new PlatformError('forbidden', 'Not allowed'));
    const cut = await exportCsv();
    expect(spy).toHaveBeenCalledTimes(1); // the re-check before the second batch is the failing step
    expect(cut.complete).toBe(false); // the client sees an aborted stream, not a clean end of file
    // no partial export is presented as a whole one: only the first batch (header + 500 rows) can have been written, never the rest
    const lines = cut.text.length === 0 ? [] : parseCsv(cut.text.trimEnd() + '\r\n').length;
    expect(lines).toBeLessThanOrEqual(1 + 500);
    expect(cut.text).not.toContain(`K${String(ROWS).padStart(5, '0')}`);

    const first = await audits();
    expect(first).toHaveLength(1);
    expect(first[0]!.data).toMatchObject({ rows: 500, complete: false });
    expect(JSON.stringify(first[0]!.data)).not.toContain('K0');

    // nothing is left holding the report: the next export (no failure injected) streams every row and is audited as complete
    const whole = await exportCsv();
    expect(whole).toMatchObject({ status: 200, complete: true });
    expect(parseCsv(whole.text)).toHaveLength(1 + ROWS);
    const after = await audits();
    expect(after).toHaveLength(2);
    expect(after[1]!.data).toMatchObject({ rows: ROWS });
    expect(after[1]!.data).not.toHaveProperty('complete');
  });

  test('the row scope changes between batches: the scoped reader\'s stream is cut after the first batch, audited with counts only, and a later export is whole', async () => {
    const gradeIs = (op: '==' | '!=', v: string) => ({ [op]: [{ var: 'row.grade' }, v] });
    const scope = (view: unknown) => setGrant(fx.ws, fx.tripsId, 'member', ['view'], { view: view as never });
    await scope(gradeIs('==', 'A'));
    const reader = t.app.get(ReportReader);
    // the scope is edited just before the re-check of the second batch; the re-check itself is the real one
    jest.restoreAllMocks(); // a clean spy: the earlier test's one is gone
    const real = reader.reauthorize.bind(reader);
    const spy = jest.spyOn(reader, 'reauthorize').mockImplementationOnce(async (ctx, id) => {
      await scope(gradeIs('!=', 'Z'));
      return real(ctx, id);
    });
    try {
      const cut = await exportCsv('carol', scopedRep);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(cut.complete).toBe(false);
      expect(parseCsv(cut.text.trimEnd() + '\r\n').length).toBeLessThanOrEqual(1 + 500);
      expect(cut.text).not.toContain(`K${String(ROWS).padStart(5, '0')}`);
      const first = await audits(scopedRep);
      expect(first).toHaveLength(1);
      expect(first[0]!.data).toMatchObject({ rows: 500, complete: false });
      expect(JSON.stringify(first[0]!.data)).not.toContain('K0');

      // under the new scope the next export streams every row and is audited as complete
      const whole = await exportCsv('carol', scopedRep);
      expect(whole).toMatchObject({ status: 200, complete: true });
      expect(parseCsv(whole.text)).toHaveLength(1 + ROWS);
      const after = await audits(scopedRep);
      expect(after).toHaveLength(2);
      expect(after[1]!.data).toMatchObject({ rows: ROWS });
      expect(after[1]!.data).not.toHaveProperty('complete');
    } finally {
      spy.mockRestore();
      await setGrant(fx.ws, fx.tripsId, 'member', ['view', 'create', 'edit', 'delete']);
    }
  });

  test('a failure in the first chunk is a normal error response and writes no export audit', async () => {
    const before = (await audits()).length;
    const r = await as('carol').get(`/v1/reports/${rep}/export`); // carol has no grant on this report
    expect(r.status).toBe(404);
    expect((await audits()).length).toBe(before);
  });
});
