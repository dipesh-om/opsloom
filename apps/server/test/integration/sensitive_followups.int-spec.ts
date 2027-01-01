// SP-CB-01 slice 3: unmask rules and gate order, same-plaintext re-send, single-cell purge, and "nothing carries the value or the token".
import { randomInt } from 'node:crypto';
import { verhoeffCheckDigit } from '@wb/types';
import { SensitiveValueService } from '../../src/common/secrets/sensitive-value.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { relOf } from '../support/physical';
import { readSecret } from '../support/secrets';

jest.setTimeout(300_000);
const REASON = 'Customer asked us to verify the record on a call';
const fakeId = (): string => {
  const base = String(randomInt(2, 10)) + Array.from({ length: 10 }, () => randomInt(0, 10)).join('');
  return base + verhoeffCheckDigit(base);
};

describe('[platform] [security] sensitive column follow-ups', () => {
  let t: TestApp;
  let ws: string;
  let n = 0;
  const vaultRows = () => adminSql<{ id: string }>(`select id from private.secrets where workspace_id = $1 and name like 'sv:%'`, [ws]);
  const fresh = async () => {
    const tbl = await makeTable(ws, 'alice', `sf${++n}`, [colReq('text', { key: 'name' }), colReq('sensitive', { key: 'uid', options: { validator: 'aadhaar' } })]);
    await setGrant(ws, tbl.id, 'member', ['view', 'export']);
    return tbl;
  };
  const cellOf = async (tableId: string, rowId: string): Promise<string | null> => {
    const [c] = await adminSql<{ phys: string }>(`select physical_name phys from public.data_columns where table_id = $1 and key = 'uid'`, [tableId]);
    const [r] = await adminSql<{ v: string | null }>(`select "${c!.phys}" v from ${await relOf(adminSql, tableId)} where id = $1`, [rowId]);
    return r!.v;
  };
  const addRow = async (tableId: string, id: string, name = 'x') => (await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name, uid: id } }).expect(201)).body.id as string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member' })).id;
    await grantPermissionRole(ws, 'carol', 'revealer', ['unmask_data']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('unmask rule: a reader at read level may reveal with the permission, a reason and the audit; without the permission it is refused and audited; a hidden column stays closed', async () => {
    const tbl = await fresh();
    const id = fakeId();
    const rowId = await addRow(tbl.id, id);
    const url = `/v1/tables/${tbl.id}/rows/${rowId}/columns/uid/unmask`;
    await setColumnLevel(ws, tbl.id, 'uid', 'member', 'read');
    const denied = await as('bob').post(url).send({ reason: REASON });
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body).includes(id)).toBe(false);
    expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'data.unmask_denied' and target_id = $2`, [ws, rowId])).toHaveLength(1);
    expect((await as('carol').post(url).send({ reason: 'too short' })).status).toBe(422);
    expect((await as('carol').post(url).send({ reason: REASON })).body).toEqual({ value: id });
    expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'data.unmask' and target_id = $2`, [ws, rowId])).toHaveLength(1);
    await setColumnLevel(ws, tbl.id, 'uid', 'member', 'hidden');
    expect((await as('carol').post(url).send({ reason: REASON })).status).toBe(404);
  });

  test('gate order: the vault is not opened for a refusal (no permission, bad reason) or when the rate limit is spent', async () => {
    const tbl = await fresh();
    await setColumnLevel(ws, tbl.id, 'uid', 'member', 'masked');
    const rowId = await addRow(tbl.id, fakeId());
    const url = `/v1/tables/${tbl.id}/rows/${rowId}/columns/uid/unmask`;
    const spy = jest.spyOn(t.app.get(SensitiveValueService), 'unmask');
    try {
      expect((await as('bob').post(url).send({ reason: REASON })).status).toBe(403);
      expect(spy).not.toHaveBeenCalled();
      // each success opens the vault exactly once (the first pass only checks); the bucket (shared by the earlier tests) refuses before any further open
      let ok = 0;
      for (let i = 0; i < 40 && (await as('carol').post(url).send({ reason: REASON })).status === 200; i += 1) ok += 1;
      expect(ok).toBeGreaterThan(0);
      expect(ok).toBeLessThan(40);
      expect(spy).toHaveBeenCalledTimes(ok);
      expect((await as('carol').post(url).send({ reason: REASON })).status).toBe(429);
      expect(spy).toHaveBeenCalledTimes(ok);
    } finally {
      spy.mockRestore();
    }
  });

  test('re-sending the same value: still exactly one sealed value, the old token gone, and the write is indistinguishable from a changed value', async () => {
    const tbl = await fresh();
    const id = fakeId();
    const rowId = await addRow(tbl.id, id);
    const before = (await cellOf(tbl.id, rowId))!;
    const rowsBefore = (await vaultRows()).length;
    const get = async () => (await as('alice').get(`/v1/tables/${tbl.id}/rows/${rowId}`)).body.row.version as number;
    const v1 = await get();
    const same = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${rowId}`).send({ values: { uid: id }, expectedVersion: v1 });
    expect(same.status).toBe(200);
    const v2 = await get();
    const other = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${rowId}`).send({ values: { uid: fakeId() }, expectedVersion: v2 });
    expect(other.status).toBe(200);
    // equal or different, a write bumps the version and answers alike: no signal says the value was the same
    expect(v2).toBe(v1 + 1);
    expect(await get()).toBe(v2 + 1);
    expect(Object.keys(same.body).sort()).toEqual(Object.keys(other.body).sort());
    expect((await vaultRows()).length).toBe(rowsBefore);
    expect((await vaultRows()).some((r) => r.id === before.slice(0, 36))).toBe(false);
  });

  test('single-cell purge: clearing one cell removes only its vault value; the other rows keep theirs', async () => {
    const tbl = await fresh();
    const a = await addRow(tbl.id, fakeId());
    const b = await addRow(tbl.id, fakeId());
    const ta = (await cellOf(tbl.id, a))!.slice(0, 36);
    const tb = (await cellOf(tbl.id, b))!.slice(0, 36);
    const v = (await as('alice').get(`/v1/tables/${tbl.id}/rows/${a}`)).body.row.version as number;
    await as('alice').patch(`/v1/tables/${tbl.id}/rows/${a}`).send({ values: { uid: null }, expectedVersion: v }).expect(200);
    const ids = (await vaultRows()).map((r) => r.id);
    expect(ids.includes(ta)).toBe(false);
    expect(ids.includes(tb)).toBe(true);
    expect(await readSecret(`sv:${ws}:${tb}`)).not.toBeNull();
  });

  test('[security] neither the value nor the token is in any exported or recorded place, and a calculation over the column is refused', async () => {
    const tbl = await fresh();
    const id = fakeId();
    const rowId = await addRow(tbl.id, id);
    const v = (await as('alice').get(`/v1/tables/${tbl.id}/rows/${rowId}`)).body.row.version as number;
    const id2 = fakeId();
    await as('alice').patch(`/v1/tables/${tbl.id}/rows/${rowId}`).send({ values: { uid: id2 }, expectedVersion: v }).expect(200);
    const token = (await cellOf(tbl.id, rowId))!.slice(0, 36);
    const hist = await adminSql<{ changes: { column: string; old: unknown; new: unknown }[] }>(`select changes from public.row_history where row_id = $1 order by created_at, id`, [rowId]);
    const uidChanges = hist.flatMap((h) => h.changes).filter((c) => c.column === 'uid');
    expect(uidChanges).toEqual([
      { column: 'uid', old: null, new: '•' },
      { column: 'uid', old: '•', new: '•' },
    ]);
    const csv = await as('alice').get(`/v1/tables/${tbl.id}/export`);
    expect(csv.status).toBe(200);
    for (const bad of [id, id2, token]) expect(String(csv.text).includes(bad)).toBe(false);
    // every table outside the data schemas (events, jobs, history, audit, webhook deliveries, ...): no value, no token; private.secrets
    // keeps ciphertext only (its name column carries the token by design)
    const tables = await adminSql<{ s: string; t: string }>(
      `select table_schema s, table_name t from information_schema.tables where table_type = 'BASE TABLE' and table_schema in ('public', 'private')`,
    );
    const hits: string[] = [];
    for (const { s, t: tn } of tables) {
      if (s === 'private' && tn === 'secrets') continue;
      for (const needle of [id, id2, token]) {
        const [r] = await adminSql<{ c: string }>(`select count(*)::text c from "${s}"."${tn}" x where x::text like $1`, [`%${needle}%`]);
        if (r!.c !== '0') hits.push(`${s}.${tn}`);
      }
    }
    expect(hits).toEqual([]);
    const calc = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'copy', label: 'Copy', type: 'text', calc: { expression: { var: 'uid' }, pin: null, inputs: { uid: { column: 'uid' } }, asOf: null } });
    expect(calc.status).toBe(422);
    expect(JSON.stringify(calc.body)).toContain('sensitive_input');
  });
});
