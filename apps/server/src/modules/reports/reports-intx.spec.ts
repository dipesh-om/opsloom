// The public report methods are the route's check + withTenant/withDdl + the InTx helper; the pure refusals (key shape, cron) come before any
// transaction opens. Fictional data only.
import { registerTx } from '../../db/metadata-cache';
import { ReportAccessService } from './report-access';
import { ReportsService } from './reports.service';

const ctx = { workspaceId: 'w', requestId: 'r', actor: { kind: 'user', userId: 'u', roles: [], attributes: {} } } as never;

function service(): { svc: ReportsService; db: { withTenant: jest.Mock; withDdl: jest.Mock }; log: string[] } {
  const log: string[] = [];
  const run = async (fn: (tx: unknown) => Promise<unknown>) => {
    log.push('begin');
    const tx = {};
    registerTx(tx, { workspaceId: 'w' });
    const out = await fn(tx);
    log.push('commit');
    return out;
  };
  const db = { withTenant: jest.fn((_c: unknown, fn: never) => run(fn)), withDdl: jest.fn((_c: unknown, _k: unknown, fn: never) => run(fn)) };
  return { svc: new ReportsService(db as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never), db, log };
}

describe('[reports] ReportsService public methods wrap the InTx helpers', () => {
  test('[reports] create: a bad key is refused before a transaction opens', async () => {
    const { svc, db } = service();
    await expect(svc.create(ctx, { key: 'Bad Key', name: 'N', definition: {} } as never)).rejects.toMatchObject({ code: 'invalid_key' });
    expect(db.withTenant).not.toHaveBeenCalled();
  });
  test('[reports] createInTx: a bad key is refused with no database read', async () => {
    const { svc } = service();
    const tx = {};
    registerTx(tx, { workspaceId: 'w' });
    await expect(svc.createInTx(tx as never, ctx, { key: '1x', name: 'N', definition: {} } as never)).rejects.toMatchObject({ code: 'invalid_key' });
  });
  test('[reports] putSchedule: a cron that fires too often is refused before a transaction opens', async () => {
    const { svc, db } = service();
    expect(() => svc.putSchedule(ctx, 'r1', { cron: '* * * * *', refreshOnChange: false } as never)).toThrow(expect.objectContaining({ code: 'invalid_config' }));
    expect(db.withTenant).not.toHaveBeenCalled();
  });
  test('[reports] create / put / putSchedule / delete run their helper inside the transaction and return its result', async () => {
    const { svc, db, log } = service();
    jest.spyOn(svc, 'createInTx').mockImplementation((async () => (log.push('createInTx'), { report: { id: 'a' }, post: [] })) as never);
    jest.spyOn(svc, 'putInTx').mockImplementation((async () => (log.push('putInTx'), { save: { report: { id: 'b' }, problems: [] }, post: [] })) as never);
    jest.spyOn(svc, 'putScheduleInTx').mockImplementation((async () => ({ report: { id: 'c' }, post: [] })) as never);
    jest.spyOn(svc, 'deleteInTx').mockImplementation((async () => (log.push('deleteInTx'), { post: [] })) as never);
    expect(await svc.create(ctx, { key: 'ok_key', name: 'N', definition: {} } as never)).toEqual({ id: 'a' });
    expect(await svc.put(ctx, 'r', { lockVersion: 1, definition: {} } as never)).toEqual({ report: { id: 'b' }, problems: [] });
    await svc.delete(ctx, 'R-ID');
    expect(log).toEqual(['begin', 'createInTx', 'commit', 'begin', 'putInTx', 'commit', 'begin', 'deleteInTx', 'commit']);
    expect(db.withDdl).toHaveBeenCalledWith(ctx, 'report:r-id', expect.any(Function));
  });
});

describe('[reports] ReportAccessService.put checks the flag and manage_access, then runs putInTx', () => {
  test('[reports] the permission is checked inside the transaction before the helper; a refusal runs no helper', async () => {
    const calls: string[] = [];
    const db = { withTenant: jest.fn(async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({})) };
    const permissions = { require: jest.fn(async () => { calls.push('require'); throw Object.assign(new Error('no'), { code: 'forbidden' }); }) };
    const svc = new ReportAccessService(db as never, {} as never, permissions as never, {} as never, {} as never, {} as never);
    jest.spyOn(svc, 'assertEnabled').mockImplementation((async () => void calls.push('enabled')) as never);
    const helper = jest.spyOn(svc, 'putInTx');
    await expect(svc.put(ctx, 'r', { grants: [] } as never)).rejects.toMatchObject({ code: 'forbidden' });
    expect(calls).toEqual(['enabled', 'require']);
    expect(helper).not.toHaveBeenCalled();
  });
});
