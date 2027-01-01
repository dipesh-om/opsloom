import type { Change, PackageModel } from '@wb/config-format';
import { accessSetFindings } from './access-sets';

/** A minimal package: roles driver and clerk, table cars, workflow trip (transition go), fictional. */
const base = (): PackageModel =>
  ({
    settings: { defaultRoleKeys: ['member'] },
    roles: {
      driver: { key: 'driver', name: 'Driver', permissions: [] },
      clerk: { key: 'clerk', name: 'Clerk', permissions: ['export_data'] },
    },
    tables: { cars: { table: { key: 'cars', module: 'ops', columns: [] }, access: { grants: [{ role: 'driver', actions: ['view'] }], columns: [] } } },
    workflows: {
      trip: {
        workflow: { access: { grants: [{ role: 'driver', canStart: false, canViewRuns: true, canDesign: false, canPublish: false }] }, stateLocks: [] },
        transitions: { go: { key: 'go', allowedRoles: ['driver'], hubScope: null } },
        samples: {},
      },
    },
  }) as unknown as PackageModel;

const edit = (f: (m: PackageModel) => void): PackageModel => {
  const m = JSON.parse(JSON.stringify(base())) as PackageModel;
  f(m);
  return m;
};
const codes = (cur: PackageModel, des: PackageModel, changes: Change[] = []) => accessSetFindings(cur, des, changes).map((f) => [f.verdict, f.code, f.objectId]);

describe('[platform] access check: the sets the column matrix does not model', () => {
  it('no change: nothing', () => {
    expect(codes(base(), base())).toEqual([]);
  });

  it('a table action beyond view/edit is a gain; removing it a loss', () => {
    const des = edit((m) => (m.tables['cars']!.access.grants[0]!.actions = ['view', 'delete']));
    expect(codes(base(), des)).toEqual([['warns', 'access_gain', 'table:cars']]);
    expect(codes(des, base())).toEqual([['warns', 'access_loss', 'table:cars']]);
  });

  it('a row scope removed or changed is a gain; added is a loss', () => {
    const scoped = edit((m) => (m.tables['cars']!.access.grants[0]!.scopes = { view: { '==': [1, 1] } }));
    const wider = edit((m) => (m.tables['cars']!.access.grants[0]!.scopes = { view: { '==': [1, 2] } }));
    expect(codes(scoped, base())).toEqual([['warns', 'access_gain', 'table:cars']]);
    expect(codes(base(), scoped)).toEqual([['warns', 'access_loss', 'table:cars']]);
    expect(codes(scoped, wider)).toEqual([['warns', 'access_gain', 'table:cars']]);
  });

  it('a role permission other than unmask_data: gained and lost', () => {
    const des = edit((m) => (m.roles['driver']!.permissions = ['manage_roles']));
    expect(codes(base(), des)).toEqual([['warns', 'access_gain', 'role:driver']]);
    expect(codes(base(), edit((m) => (m.roles['clerk']!.permissions = [])))).toEqual([['warns', 'access_loss', 'role:clerk']]);
  });

  it('a role memberScope: removed or changed widens, added narrows', () => {
    const scoped = edit((m) => ((m.roles['clerk'] as { memberScope?: string }).memberScope = 'reports_to'));
    expect(codes(scoped, base())).toEqual([['warns', 'access_gain', 'role:clerk']]);
    expect(codes(base(), scoped)).toEqual([['warns', 'access_loss', 'role:clerk']]);
  });

  it('workflow access grants: a flag turned on is a gain, off a loss', () => {
    const des = edit((m) => (m.workflows['trip']!.workflow.access.grants[0]!.canPublish = true));
    expect(codes(base(), des)).toEqual([['warns', 'access_gain', 'workflow:trip']]);
    expect(codes(des, base())).toEqual([['warns', 'access_loss', 'workflow:trip']]);
  });

  it('transition allowedRoles: a role added is a gain, removed a loss', () => {
    const des = edit((m) => m.workflows['trip']!.transitions['go']!.allowedRoles.push('clerk'));
    expect(codes(base(), des)).toEqual([['warns', 'access_gain', 'transition:trip.go']]);
    expect(codes(des, base())).toEqual([['warns', 'access_loss', 'transition:trip.go']]);
  });

  it('a transition hubScope: removed widens, added narrows', () => {
    const scoped = edit((m) => ((m.workflows['trip']!.transitions['go'] as { hubScope?: unknown }).hubScope = { '==': [1, 1] }));
    expect(codes(scoped, base())).toEqual([['warns', 'access_gain', 'transition:trip.go']]);
    expect(codes(base(), scoped)).toEqual([['warns', 'access_loss', 'transition:trip.go']]);
  });

  it('state locks: a lock removed or relaxed is a gain, added or tightened a loss', () => {
    const locked = edit((m) => m.workflows['trip']!.workflow.stateLocks.push({ state: 'done', column: 'cars.plate', level: 'read' }));
    const hidden = edit((m) => m.workflows['trip']!.workflow.stateLocks.push({ state: 'done', column: 'cars.plate', level: 'hidden' }));
    expect(codes(locked, base())).toEqual([['warns', 'access_gain', 'workflow:trip']]);
    expect(codes(base(), locked)).toEqual([['warns', 'access_loss', 'workflow:trip']]);
    expect(codes(locked, hidden)).toEqual([['warns', 'access_loss', 'workflow:trip']]);
    expect(codes(hidden, locked)).toEqual([['warns', 'access_gain', 'workflow:trip']]);
  });

  it('defaultRoleKeys: a key added is a gain (every joiner gets it), removed a loss', () => {
    const des = edit((m) => m.settings.defaultRoleKeys.push('clerk'));
    expect(codes(base(), des)).toEqual([['warns', 'access_gain', 'settings:settings']]);
    expect(codes(des, base())).toEqual([['warns', 'access_loss', 'settings:settings']]);
  });

  it('a pure role or table rename is not an access change', () => {
    const des = edit((m) => {
      m.roles['courier'] = { ...m.roles['driver']!, key: 'courier' };
      delete m.roles['driver'];
      m.tables['cars']!.access.grants[0]!.role = 'courier';
      m.workflows['trip']!.workflow.access.grants[0]!.role = 'courier';
      m.workflows['trip']!.transitions['go']!.allowedRoles = ['courier'];
    });
    const rename: Change = { op: 'rename', id: 'role:courier', kind: 'role', key: 'courier', fromKey: 'driver' };
    expect(codes(base(), des, [rename])).toEqual([]);
  });

  it('findings name keys only, never an expression', () => {
    const f = accessSetFindings(base(), edit((m) => (m.tables['cars']!.access.grants[0]!.scopes = { view: { '==': [{ var: 'row.secret' }, 'CANARY'] } })), []);
    expect(JSON.stringify(f)).not.toContain('CANARY');
  });
});
