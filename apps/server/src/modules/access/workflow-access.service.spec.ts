import { WorkflowAccessService, rowWithCreator } from './workflow-access.service';

// `assertAttributeRefsKnown` is the check `putWorkflowGrant` and `updateTransitionAccess` run on a condition before saving it.
const check = (svc: WorkflowAccessService, logic: unknown): Promise<void> =>
  (svc as unknown as { assertAttributeRefsKnown(tx: unknown, ws: string, logic: unknown): Promise<void> }).assertAttributeRefsKnown({}, 'ws', logic);

function service(keys: string[] = ['region']): { svc: WorkflowAccessService; defs: jest.SpyInstance } {
  const svc = new WorkflowAccessService({} as never, {} as never, {} as never, {} as never);
  const defs = jest.spyOn(svc as unknown as { attributeDefs: () => Promise<unknown[]> }, 'attributeDefs').mockResolvedValue(keys.map((key) => ({ key, source: null })));
  return { svc, defs };
}

describe('[rules] workflow access conditions', () => {
  test.each([
    ['a rule call', { '==': [{ rule: ['limit', { a: 1 }] }, true] }],
    ['a nested rule call', { and: [{ '==': [{ var: 'actor.attributes.region' }, 'eu'] }, { or: [{ rule: ['limit', {}] }] }] }],
    ['a param', { '>': [{ var: 'actor.id' }, { param: 'p' }] }],
  ])('[rules] %s is refused with 422 invalid_definition before anything is read', async (_n, logic) => {
    const { svc, defs } = service();
    await expect(check(svc, logic)).rejects.toMatchObject({ code: 'invalid_definition', message: 'Access conditions cannot call rules' });
    expect(defs).not.toHaveBeenCalled();
  });

  test('[rules] an unknown attribute is still unknown_attribute', async () => {
    const { svc } = service(['region']);
    await expect(check(svc, { '==': [{ var: 'actor.attributes.dept' }, 'x'] })).rejects.toMatchObject({ code: 'unknown_attribute' });
  });

  test('[rules] an old-only condition behaves as before: known attributes pass, none reads nothing, null is accepted', async () => {
    const { svc, defs } = service(['region']);
    await expect(check(svc, { '==': [{ var: 'actor.attributes.region' }, 'eu'] })).resolves.toBeUndefined();
    expect(defs).toHaveBeenCalledTimes(1);
    await expect(check(svc, { in: ['admin', { var: 'actor.roles' }] })).resolves.toBeUndefined();
    expect(defs).toHaveBeenCalledTimes(1);
    await expect(check(svc, null)).resolves.toBeUndefined();
  });
});

describe('[rules] the row a condition reads', () => {
  test('[rules] a column keyed id or created_by cannot stand in for the system fields, on a start (no stored row) too', () => {
    const row = rowWithCreator({ id: 'forged', created_by: 'forged', amount: 5 }, null, null);
    expect(row).toMatchObject({ id: '', created_by: null, amount: 5 });
    expect(rowWithCreator({ id: 'forged' }, 'row-1', 'user-1')).toMatchObject({ id: 'row-1', created_by: 'user-1' });
  });
});
