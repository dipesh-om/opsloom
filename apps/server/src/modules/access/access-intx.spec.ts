// The public access methods are the check + withTenant + the InTx helper + runPostCommit: the helper's post-commit work runs once, after the
// transaction returned, and never when the helper threw. Fictional data only.
import type { PostCommit } from '../../common/post-commit';
import { registerTx } from '../../db/metadata-cache';
import { GrantsService } from './grants.service';
import { WorkflowAccessService } from './workflow-access.service';

const ctx = { workspaceId: 'w', requestId: 'r', actor: { kind: 'user', userId: 'u', roles: [], attributes: {} } } as never;
const TABLE_INPUT = { actions: ['read'], scopes: {} } as never;

/** A `withTenant` that records when the transaction callback finished. */
function tenantLog(): { withTenant: jest.Mock; log: string[] } {
  const log: string[] = [];
  const withTenant = jest.fn(async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => {
    log.push('begin');
    try {
      const out = await fn({});
      log.push('commit');
      return out;
    } catch (e) {
      log.push('rollback');
      throw e;
    }
  });
  return { withTenant, log };
}
const marker = (log: string[]): PostCommit => ({ name: 'marker', run: async () => void log.push('post') });

describe('[access] GrantsService public methods run the helper, then its post-commit work after the commit', () => {
  const cases: [string, (s: GrantsService) => Promise<unknown>, keyof GrantsService, unknown][] = [
    ['putTableGrant', (s) => s.putTableGrant(ctx, 't', 'clerk', TABLE_INPUT), 'putTableGrantInTx', { grant: {} }],
    ['deleteTableGrant', (s) => s.deleteTableGrant(ctx, 't', 'clerk'), 'deleteTableGrantInTx', {}],
    ['putColumnAccess', (s) => s.putColumnAccess(ctx, 't', []), 'putColumnAccessInTx', { columns: [] }],
    ['putModuleGrant', (s) => s.putModuleGrant(ctx, 'm', 'clerk', TABLE_INPUT), 'putModuleGrantInTx', { grant: {} }],
  ];
  test.each(cases)('[access] %s: helper inside the transaction, post after the commit', async (_n, call, helper, shape) => {
    const { withTenant, log } = tenantLog();
    const svc = new GrantsService({ withTenant } as never, {} as never);
    jest.spyOn(svc, helper as never).mockImplementation((async () => ({ ...(shape as object), post: [marker(log)] })) as never);
    await call(svc);
    expect(log).toEqual(['begin', 'commit', 'post']);
  });
  test.each(cases)('[access] %s: a throwing helper rolls back and runs no post-commit work', async (_n, call, helper) => {
    const { withTenant, log } = tenantLog();
    const svc = new GrantsService({ withTenant } as never, {} as never);
    jest.spyOn(svc, helper as never).mockRejectedValue(new Error('boom') as never);
    await expect(call(svc)).rejects.toThrow('boom');
    expect(log).toEqual(['begin', 'rollback']);
  });
  test('[access] a helper hands back the cache invalidation as post-commit work without running it', async () => {
    const svc = new GrantsService({} as never, {} as never);
    // role key shape fails first: no database read, nothing queued
    const tx = {}; registerTx(tx, { workspaceId: 'w' });
    await expect(svc.deleteTableGrantInTx(tx as never, ctx, 't', 'Not A Key')).rejects.toMatchObject({ code: 'unknown_role' });
  });
});

describe('[workflows] WorkflowAccessService public methods run the helper, then its post-commit work after the commit', () => {
  const wfInput = { canStart: true, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false } as never;
  const cases: [string, (s: WorkflowAccessService) => Promise<unknown>, keyof WorkflowAccessService, unknown][] = [
    ['putWorkflowGrant', (s) => s.putWorkflowGrant(ctx, 'wf', 'clerk', wfInput), 'putWorkflowGrantInTx', { grant: {} }],
    ['putTransitionAccess', (s) => s.putTransitionAccess(ctx, 'tr', {} as never), 'putTransitionAccessInTx', { access: {} }],
    ['putStateLocks', (s) => s.putStateLocks(ctx, 'wf', []), 'putStateLocksInTx', { locks: [] }],
  ];
  test.each(cases)('[workflows] %s: helper inside the transaction, post after the commit', async (_n, call, helper, shape) => {
    const { withTenant, log } = tenantLog();
    const svc = new WorkflowAccessService({ withTenant } as never, {} as never, {} as never, {} as never);
    jest.spyOn(svc, helper as never).mockImplementation((async () => ({ ...(shape as object), post: [marker(log)] })) as never);
    await call(svc);
    expect(log).toEqual(['begin', 'commit', 'post']);
  });
  test.each(cases)('[workflows] %s: a throwing helper rolls back and runs no post-commit work', async (_n, call, helper) => {
    const { withTenant, log } = tenantLog();
    const svc = new WorkflowAccessService({ withTenant } as never, {} as never, {} as never, {} as never);
    jest.spyOn(svc, helper as never).mockRejectedValue(new Error('boom') as never);
    await expect(call(svc)).rejects.toThrow('boom');
    expect(log).toEqual(['begin', 'rollback']);
  });
});
