import { registerTx } from '../../db/metadata-cache';
import { GrantsService } from './grants.service';
import { WorkflowAccessService } from './workflow-access.service';

const RULE = { '==': [{ rule: ['limit', { a: 1 }] }, true] };
const NESTED = { and: [{ '==': [1, 1] }, { or: [{ rule: ['limit', {}] }] }] };
const ctx = { workspaceId: 'w', requestId: 'r', actor: { kind: 'user', userId: 'u', roles: [], attributes: {} } } as never;
const msg = { code: 'invalid_definition', message: 'Access conditions cannot call rules' };

function grants(): { svc: GrantsService; withTenant: jest.Mock } {
  const withTenant = jest.fn(async () => {
    throw new Error('the database must not be read');
  });
  return { svc: new GrantsService({ withTenant } as never, {} as never), withTenant };
}

describe('[rules] access grants refuse rule calls in every scope', () => {
  test('[rules] a module grant is refused even for a module with no tables, before any read', async () => {
    const { svc, withTenant } = grants();
    await expect(svc.putModuleGrant(ctx, 'm1', 'clerk', { actions: ['read'], scopes: { read: RULE } } as never)).rejects.toMatchObject(msg);
    await expect(svc.putModuleGrant(ctx, 'm1', 'clerk', { actions: ['read'], scopes: { read: NESTED } } as never)).rejects.toMatchObject(msg);
    expect(withTenant).not.toHaveBeenCalled();
  });

  test('[rules] a table grant is refused before any metadata read', async () => {
    const { svc, withTenant } = grants();
    await expect(svc.putTableGrant(ctx, 't1', 'clerk', { actions: ['read'], scopes: { read: RULE } } as never)).rejects.toMatchObject(msg);
    expect(withTenant).not.toHaveBeenCalled();
  });

  test('[rules] a workflow grant is refused before the role check', async () => {
    const withTenant = jest.fn(async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {};
      registerTx(tx, { workspaceId: 'w' });
      return fn(tx);
    });
    const svc = new WorkflowAccessService({ withTenant } as never, {} as never, {} as never, {} as never);
    const role = jest.spyOn(svc as unknown as { assertRoleExists: () => Promise<void> }, 'assertRoleExists');
    await expect(svc.putWorkflowGrant(ctx, 'wf', 'clerk', { canStart: true, startCondition: RULE, canViewRuns: false, canDesign: false, canPublish: false } as never)).rejects.toMatchObject(msg);
    expect(role).not.toHaveBeenCalled();
  });
});

describe('[security] a grant with delete and no delete scope', () => {
  const edit = { '==': [1, 1] };
  test('[security] is refused when create or edit is scoped: no scope would let the role delete every row', async () => {
    for (const scopes of [{ edit }, { create: edit }, { create: edit, edit }]) {
      const { svc, withTenant } = grants();
      await expect(svc.putTableGrant(ctx, 't1', 'clerk', { actions: ['view', 'create', 'edit', 'delete'], scopes } as never)).rejects.toMatchObject({ code: 'validation_failed', details: { action: 'delete' } });
      await expect(svc.putModuleGrant(ctx, 'm1', 'clerk', { actions: ['view', 'create', 'edit', 'delete'], scopes } as never)).rejects.toMatchObject({ code: 'validation_failed', details: { action: 'delete' } });
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  test('[security] passes the precheck with a delete scope, an explicit null (every row), no scoped create or edit, or no delete action', async () => {
    for (const [actions, scopes] of [
      [['edit', 'delete'], { edit, delete: edit }],
      [['edit', 'delete'], { edit, delete: null }],
      [['view', 'edit', 'delete'], {}],
      [['view', 'edit'], { edit }],
    ] as const) {
      const { svc, withTenant } = grants();
      // past the precheck the grant reads the database, which this test refuses: that error means the precheck let it through
      await expect(svc.putTableGrant(ctx, 't1', 'clerk', { actions, scopes } as never)).rejects.toThrow('the database must not be read');
      expect(withTenant).toHaveBeenCalled();
    }
  });
});
