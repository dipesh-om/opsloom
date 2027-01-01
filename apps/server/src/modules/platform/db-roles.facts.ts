import { allowedPrivs, type RelationFact, type RoleFacts, type ForeignFact, relationKind } from './db-roles.logic';

/** Runs one parameterised read; a Kysely transaction, a DdlPool session and a test client all fit. */
export type RunQuery = (text: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

const ROLE_FLAGS = [
  ['rolcanlogin', 'login'], ['rolsuper', 'superuser'], ['rolcreaterole', 'createrole'], ['rolcreatedb', 'createdb'],
  ['rolreplication', 'replication'], ['rolbypassrls', 'bypassrls'],
] as const;

/** The direct privileges `grantee` holds in an ACL, as a sorted array (empty for a null ACL or no entry). */
const privs = (acl: string, grantee: string): string =>
  `coalesce((select array_agg(a.privilege_type order by a.privilege_type) from aclexplode(${acl}) a where a.grantee = ${grantee}), '{}'::text[])`;

/** The grant an object holds for the workspace role, restricted to rows where it holds one. */
const heldBy = (acl: string): string => `lateral (select array_agg(a.privilege_type order by a.privilege_type) as p from aclexplode(${acl}) a where a.grantee = r.oid) g`;

/**
 * Reads the catalog facts of one workspace's role: the role, its schema's owner and grants, every relation of that schema
 * with the role's and wb_app's direct privileges, and every grant the role holds anywhere else (relations, schemas,
 * functions, columns, default privileges). Catalog reads only (readable by any role); the foreign-grant scan is driven by
 * the role's own `pg_shdepend` rows.
 */
export async function loadFacts(run: RunQuery, role: string, schema: string): Promise<RoleFacts> {
  const roleRow = (await run(`select rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls from pg_catalog.pg_roles where rolname = $1`, [role]))[0];
  const flags = roleRow ? ROLE_FLAGS.filter(([col]) => roleRow[col] === true).map(([, name]) => name as string) : [];

  const ns = (await run(
    `select pg_catalog.pg_get_userbyid(n.nspowner) as owner,
            ${privs('n.nspacl', '(select oid from pg_catalog.pg_roles where rolname = $1)')} as actual,
            ${privs('n.nspacl', '(select oid from pg_catalog.pg_roles where rolname = \'wb_app\')')} as expected
     from pg_catalog.pg_namespace n where n.nspname = $2`, [role, schema]))[0];

  const rels = await run(
    `select c.relname as name, c.relkind::text as relkind, pg_catalog.pg_get_userbyid(c.relowner) as owner,
            ${privs('c.relacl', '(select oid from pg_catalog.pg_roles where rolname = $1)')} as actual,
            ${privs('c.relacl', '(select oid from pg_catalog.pg_roles where rolname = \'wb_app\')')} as expected
     from pg_catalog.pg_class c
     where c.relnamespace = (select oid from pg_catalog.pg_namespace where nspname = $2) and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
     order by c.relname`, [role, schema]);

  // Every grant the role holds anywhere is recorded in pg_shdepend (deptype 'a', one row per object and, for a column, per column),
  // so the scan reads the role's own few rows and joins them to the catalogs by key: no pass over every relation, function and column.
  const foreign = roleRow
    ? await run(
      `with r as (select oid from pg_catalog.pg_roles where rolname = $1),
            d as (select sd.classid, sd.objid, sd.objsubid from pg_catalog.pg_shdepend sd, r
                  where sd.refclassid = 'pg_catalog.pg_authid'::regclass and sd.refobjid = r.oid and sd.deptype = 'a'
                    and sd.dbid = (select oid from pg_catalog.pg_database where datname = pg_catalog.current_database()))
       select 'relation' as cls, n.nspname as ns, c.relname as name, c.relkind::text as sub, null::text as args,
              pg_catalog.pg_get_userbyid(c.relowner) as owner, g.p as privs
       from d join pg_catalog.pg_class c on d.classid = 'pg_catalog.pg_class'::regclass and c.oid = d.objid and d.objsubid = 0
              join pg_catalog.pg_namespace n on n.oid = c.relnamespace, r, ${heldBy('c.relacl')}
       where g.p is not null and n.nspname <> $2
       union all
       select 'schema', n.nspname, null, null, null, pg_catalog.pg_get_userbyid(n.nspowner), g.p
       from d join pg_catalog.pg_namespace n on d.classid = 'pg_catalog.pg_namespace'::regclass and n.oid = d.objid, r, ${heldBy('n.nspacl')}
       where g.p is not null and n.nspname <> $2
       union all
       select 'function', n.nspname, p.proname, null, pg_catalog.pg_get_function_identity_arguments(p.oid), pg_catalog.pg_get_userbyid(p.proowner), g.p
       from d join pg_catalog.pg_proc p on d.classid = 'pg_catalog.pg_proc'::regclass and p.oid = d.objid
              join pg_catalog.pg_namespace n on n.oid = p.pronamespace, r, ${heldBy('p.proacl')}
       where g.p is not null
       union all
       select 'column', n.nspname, c.relname, a.attname::text, null, pg_catalog.pg_get_userbyid(c.relowner), g.p
       from d join pg_catalog.pg_class c on d.classid = 'pg_catalog.pg_class'::regclass and c.oid = d.objid and d.objsubid > 0
              join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum = d.objsubid
              join pg_catalog.pg_namespace n on n.oid = c.relnamespace, r, ${heldBy('a.attacl')}
       where g.p is not null and not a.attisdropped
       union all
       select 'default', (select nspname from pg_catalog.pg_namespace where oid = x.defaclnamespace), null, x.defaclobjtype::text, null,
              pg_catalog.pg_get_userbyid(x.defaclrole), g.p
       from d join pg_catalog.pg_default_acl x on d.classid = 'pg_catalog.pg_default_acl'::regclass and x.oid = d.objid, r, ${heldBy('x.defaclacl')}
       where g.p is not null`, [role, schema])
    : [];

  const relations: RelationFact[] = rels.map((x) => {
    const kind = relationKind(x.relkind as string);
    return { name: x.name as string, kind, owner: x.owner as string, actual: x.actual as string[], expected: allowedPrivs(kind, x.expected as string[]) };
  });
  return {
    schemaName: schema,
    roleName: role,
    role: { exists: roleRow !== undefined, flags },
    schema: { exists: ns !== undefined, owner: (ns?.owner as string | undefined) ?? null, actual: (ns?.actual as string[] | undefined) ?? [], expected: allowedPrivs('schema', (ns?.expected as string[] | undefined) ?? []) },
    relations,
    foreign: foreign.map((x): ForeignFact => ({
      cls: x.cls as ForeignFact['cls'],
      ns: (x.ns as string | null) ?? null,
      name: (x.name as string | null) ?? null,
      sub: (x.sub as string | null) ?? null,
      args: (x.args as string | null) ?? null,
      owner: x.owner as string,
      privs: x.privs as string[],
    })),
  };
}
