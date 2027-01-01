import { AccessService } from './access.service';

// (Track R final review H) a calc change compares the levels of many role sets: the raw inputs load ONCE, the pure resolve runs per set.
describe('[access] effectiveAccessForActorsIn loads the grants once for N actors', () => {
  test('one load for 60 sets, one result per actor in order, and an owner set gets full access', async () => {
    const svc = new AccessService({} as never, {} as never);
    const raw = {
      table: { table: { id: 't1', moduleId: 'm1' }, columnsByKey: new Map([['a', { key: 'a', type: 'number', isSystem: false, deletedAt: null, id: 'c1' }]]) },
      tableGrants: new Map(),
      moduleGrants: new Map(),
      columnAccess: [],
      linkTables: new Map(),
      transitionsByWorkflow: new Map(),
      boundWorkflowIds: [],
      startableRoles: new Map(),
    };
    const loadGrants = jest.fn().mockResolvedValue(raw);
    (svc as unknown as { loadGrants: jest.Mock }).loadGrants = loadGrants;
    const actors = Array.from({ length: 60 }, (_, i) => ({ kind: 'user' as const, userId: null, roles: i === 59 ? ['owner'] : [`r${i}`], attributes: {} }));
    const out = await svc.effectiveAccessForActorsIn({} as never, actors, 't1');
    expect(loadGrants).toHaveBeenCalledTimes(1);
    expect(out).toHaveLength(60);
    expect(out[0].columns).toEqual({ a: 'hidden' });
    expect(out[59].columns).toEqual({ a: 'edit' });
  });
});
