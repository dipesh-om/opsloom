import { allowedPrivs, dropRoleSql, evaluate, provisionSql, repairPlan, roleName, type RoleFacts } from './db-roles.logic';

const WS = '0192f0aa-0000-7000-8000-00000000abcd';
const ROLE = 'wb_ws_0192f0aa00007000800000000000abcd';
const SCHEMA = 'data_acme';
const DEFAULTS = [
  { cls: 'default' as const, ns: SCHEMA, name: null, sub: 'r', args: null, owner: 'wb_ddl', privs: ['INSERT', 'SELECT', 'UPDATE'] },
  { cls: 'default' as const, ns: SCHEMA, name: null, sub: 'S', args: null, owner: 'wb_ddl', privs: ['USAGE'] },
];
const healthy = (): RoleFacts => ({
  schemaName: SCHEMA,
  roleName: ROLE,
  role: { exists: true, flags: [] },
  schema: { exists: true, owner: 'wb_ddl', actual: ['USAGE'], expected: ['USAGE'] },
  relations: [{ name: 't_cars', kind: 'table', owner: 'wb_ddl', actual: ['INSERT', 'SELECT', 'UPDATE'], expected: ['INSERT', 'SELECT', 'UPDATE'] }],
  foreign: [...DEFAULTS],
});

describe('[platform-admin] db roles: logic', () => {
  test('role name is wb_ws_ + 32 hex of the workspace id; anything else throws', () => {
    expect(roleName(WS)).toBe(ROLE);
    expect(roleName(WS.toUpperCase())).toBe(ROLE);
    expect(() => roleName('x; drop role postgres')).toThrow();
  });

  test('exactly the expected grants are healthy', () => {
    const v = evaluate(healthy());
    expect(v.status).toBe('healthy');
    expect(v.tableCount).toBe(1);
    expect(v.grants).toEqual([{ table: 't_cars', tableId: null, expected: ['insert', 'select', 'update'], actual: ['insert', 'select', 'update'], ok: true }]);
  });

  test('no schema and no role is healthy; a role without schema is healthy; schema without role is missing_role', () => {
    expect(evaluate({ ...healthy(), role: { exists: false, flags: [] }, schema: { exists: false, owner: null, actual: [], expected: [] }, relations: [], foreign: [] }).status).toBe('healthy');
    expect(evaluate({ ...healthy(), schema: { exists: false, owner: null, actual: [], expected: [] }, relations: [], foreign: [] }).status).toBe('healthy');
    const v = evaluate({ ...healthy(), role: { exists: false, flags: [] } });
    expect(v.status).toBe('missing_role');
    expect(v.problems[0].kind).toBe('role_missing');
  });

  test('a revoked grant, a stray grant, a foreign grant and a login flag are each reported', () => {
    const f = healthy();
    f.relations[0].actual = ['SELECT'];
    f.relations.push({ name: 'r_x', kind: 'matview', owner: 'wb_ddl', actual: ['SELECT'], expected: [] });
    f.foreign.push({ cls: 'relation', ns: 'data_other', name: 't_secret', sub: 'r', args: null, owner: 'wb_ddl', privs: ['SELECT'] });
    f.role.flags = ['login'];
    const v = evaluate(f);
    expect(v.status).toBe('drifted');
    expect(v.problems.map((p) => p.kind).sort()).toEqual(['foreign_grant', 'stray_grant', 'stray_grant', 'table_not_granted']);
  });

  test('missing or wrong default privileges are reported', () => {
    const f = healthy();
    f.foreign = [DEFAULTS[0]];
    expect(evaluate(f).problems.map((p) => p.kind)).toEqual(['default_privileges']);
    f.foreign = [{ ...DEFAULTS[0], privs: ['DELETE', 'SELECT'] }, DEFAULTS[1]];
    expect(evaluate(f).status).toBe('drifted');
  });

  test('repair of a healthy workspace is empty', () => {
    expect(repairPlan(healthy(), { createMissing: false })).toEqual({ steps: [], unrepairable: [] });
  });

  test('repair re-grants and revokes only on this schema and on foreign objects wb_ddl owns', () => {
    const f = healthy();
    f.relations[0].actual = [];
    f.foreign.push({ cls: 'relation', ns: 'data_other', name: 't_secret', sub: 'r', args: null, owner: 'wb_ddl', privs: ['SELECT'] });
    f.foreign.push({ cls: 'relation', ns: 'public', name: 'workspaces', sub: 'r', args: null, owner: 'wb_owner', privs: ['SELECT'] });
    const p = repairPlan(f, { createMissing: false });
    const sqls = p.steps.map((x) => x.sql);
    expect(sqls).toContain(`grant INSERT, SELECT, UPDATE on table "data_acme"."t_cars" to ${ROLE}`);
    expect(sqls).toContain(`revoke all on table "data_other"."t_secret" from ${ROLE}`);
    expect(sqls.join('\n')).not.toContain('workspaces');
    expect(p.unrepairable.join(' ')).toContain('workspaces');
  });

  test('a missing role is repaired only when asked to create it', () => {
    const f = { ...healthy(), role: { exists: false, flags: [] }, foreign: [] as RoleFacts['foreign'] };
    expect(repairPlan(f, { createMissing: false }).steps).toEqual([]);
    const p = repairPlan(f, { createMissing: true });
    expect(p.steps[0].sql).toBe(`select private.ensure_ws_role('${WS}'::uuid)`);
    expect(p.steps.map((x) => x.sql).join('\n')).not.toMatch(/create role|alter role/);
    expect(p.steps.map((x) => x.sql).join('\n')).toContain(`alter default privileges for role wb_ddl in schema "data_acme" grant`);
  });

  test('[security] bad role or schema names never reach a statement', () => {
    expect(() => repairPlan({ ...healthy(), roleName: 'postgres' }, { createMissing: true })).toThrow();
    expect(() => repairPlan({ ...healthy(), schemaName: 'public' }, { createMissing: true })).toThrow();
    expect(() => provisionSql(WS, 'data_x"; drop schema public; --')).toThrow();
    expect(() => provisionSql('nope', SCHEMA)).toThrow();
  });

  test('provisioning creates the role if missing, grants usage and the default privileges; it is nologin', () => {
    const s = provisionSql(WS, SCHEMA);
    expect(s[0]).toBe(`select private.ensure_ws_role('${WS}'::uuid)`);
    expect(s).toContain(`grant usage on schema "data_acme" to ${ROLE}`);
    expect(s.filter((x) => x.startsWith('alter default privileges for role wb_ddl in schema "data_acme"'))).toHaveLength(2);
    expect(dropRoleSql(WS)).toBe(`select private.drop_ws_role('${WS}'::uuid)`);
    expect(s.join('\n')).not.toMatch(/create role|alter role|drop role/);
  });

  test('[security] the expected privileges are cut to a fixed allowlist, whatever wb_app holds', () => {
    expect(allowedPrivs('table', ['DELETE', 'INSERT', 'SELECT', 'TRUNCATE', 'UPDATE'])).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(allowedPrivs('sequence', ['SELECT', 'UPDATE', 'USAGE'])).toEqual(['USAGE']);
    expect(allowedPrivs('schema', ['CREATE', 'USAGE'])).toEqual(['USAGE']);
    expect(allowedPrivs('view', ['DELETE', 'SELECT'])).toEqual(['SELECT']);
    expect(allowedPrivs('matview', ['SELECT'])).toEqual([]);
  });

  test('a role attribute is reset through set_ws_role_nologin', () => {
    const f = { ...healthy(), role: { exists: true, flags: ['login', 'createrole'] } };
    expect(repairPlan(f, { createMissing: false }).steps[0].sql).toBe(`select private.set_ws_role_nologin('${WS}'::uuid)`);
  });
});
