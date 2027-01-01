// CE-A3 A3.3b: the revealed value and the written reason never reach the logs (docs/architecture/design/ce-a3-unmask-endpoint.md §7).
process.env.LOG_LEVEL = 'info';
import fs from 'node:fs';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';

const SECRET = 'LOGPROBE-SECRET-5531';
const REASON = 'Verifying the record with the customer by phone';

describe('[security] [access] unmask logs', () => {
  jest.setTimeout(120_000);
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member' })).id;
    await grantPermissionRole(ws, 'carol', 'revealer', ['unmask_data']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('[security] success, refusal and invalid reason write no value and no reason to any log line', async () => {
    const tbl = await makeTable(ws, 'alice', 'umlog', [colReq('text', { key: 'ssn' })]);
    await setGrant(ws, tbl.id, 'member', ['view']);
    const c = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { ssn: SECRET } });
    await setColumnLevel(ws, tbl.id, 'ssn', 'member', 'masked');
    const written: string[] = [];
    const realSync = fs.writeSync;
    const spies = [
      jest.spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
        written.push(String(data));
        return (realSync as (...a: unknown[]) => number)(fd, data, ...rest);
      }) as typeof fs.writeSync),
      jest.spyOn(process.stdout, 'write').mockImplementation(((d: unknown) => (written.push(String(d)), true)) as typeof process.stdout.write),
    ];
    try {
      const u = `/v1/tables/${tbl.id}/rows/${c.body.id}/columns/ssn/unmask`;
      expect((await as('carol').post(u).send({ reason: REASON })).body).toEqual({ value: SECRET });
      await as('bob').post(u).send({ reason: REASON }); // missing permission
      await as('carol').post(u).send({ reason: `the value is ${SECRET}` }); // invalid reason (repeats the value)
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      for (const s of spies) s.mockRestore();
    }
    // the probe is only meaningful if request logs were captured at all
    expect(written.join('').includes('/unmask')).toBe(true);
    expect(written.join('')).not.toContain(SECRET);
    expect(written.join('')).not.toContain('Verifying the record');
    expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'data.unmask'`, [ws])).toHaveLength(1);
  });
});
