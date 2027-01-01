import { adminSql } from './db';

// Spec §5.8 / §2.4: lint over every generated table (`data_%` schemas, relkind r/p). Each check returns the offending
// `schema.table` (or `schema.sequence`, `schema`) names, sorted; an empty list means the check passes.

const lit = (v: string): string => `'${v.replace(/'/g, "''")}'`;

/**
 * The registry of catalogue tables as a `values` relation `(sch, phys, hex)`: the workspace schema (data_<workspaces.key>, read from the catalogue; the single
 * `dataSchemaOf` seam is for tests), the STORED `data_tables.physical_name`, and the table id's hex (what the frozen `s_<hex>` names).
 */
async function registry(): Promise<string> {
  // The schema comes from the catalogue itself (`data_<workspaces.key>`), so a table of a workspace this process did not
  // create (another suite, another run on the same stack) is still recognised.
  const rows = await adminSql<{ id: string; sch: string; physical_name: string }>(
    `select t.id, 'data_' || w.key sch, t.physical_name from public.data_tables t join public.workspaces w on w.id = t.workspace_id`,
  );
  if (rows.length === 0) return `(select null::text, null::text, null::text where false)`;
  return `(values ${rows.map((r) => `(${lit(r.sch)}, ${lit(r.physical_name)}, ${lit(r.id.replace(/-/g, ''))})`).join(', ')})`;
}

/**
 * Generated tables (`data_%` schemas, relkind r/p), keyed by the stored physical name: `hex` is the id hex of the
 * catalogue table with that schema and `physical_name`; a table the catalogue does not know has `hex` null.
 */
async function generated(): Promise<string> {
  return `
  select c.oid, s.nspname sch, c.relname tbl, r.hex hex
  from pg_class c join pg_namespace s on s.oid = c.relnamespace
  left join ${await registry()} r(sch, phys, hex) on r.sch = s.nspname and r.phys = c.relname
  where s.nspname like 'data\\_%' and c.relkind in ('r', 'p')`;
}

async function names(query: string): Promise<string[]> {
  const rows = await adminSql<{ name: string }>(`select distinct name from (${query}) q order by name`);
  return rows.map((r) => r.name);
}

/**
 * Every generated table has RLS enabled, is owned by wb_ddl, is in the catalogue (its name is its key) and has the `tenant_wall` policy for
 * wb_app (all commands, with a USING and a WITH CHECK clause); every `data_%` schema is owned by wb_ddl.
 */
async function rlsAndOwner(): Promise<string[]> {
  const GENERATED = await generated();
  return names(`
    select g.sch || '.' || g.tbl name
    from (${GENERATED}) g join pg_class c on c.oid = g.oid
    where not c.relrowsecurity
       or c.relowner <> 'wb_ddl'::regrole
       or g.hex is null
       or not exists (
         select 1 from pg_policy p
         where p.polrelid = g.oid and p.polname = 'tenant_wall' and p.polcmd = '*' and p.polpermissive
           and p.polroles = array['wb_app'::regrole::oid] and p.polqual is not null and p.polwithcheck is not null)
    union all
    select s.nspname from pg_namespace s where s.nspname like 'data\\_%' and s.nspowner <> 'wb_ddl'::regrole`);
}

/**
 * Nothing on a generated table, its schema or its sequences for anon or authenticated (directly or through PUBLIC);
 * wb_app has no DELETE or TRUNCATE on a generated table.
 */
async function grants(): Promise<string[]> {
  const GENERATED = await generated();
  return names(`
    select g.sch || '.' || g.tbl name
    from (${GENERATED}) g
    cross join unnest(array['anon', 'authenticated']) r(role)
    cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p(priv)
    where has_table_privilege(r.role, g.oid, p.priv)
    union all
    select g.sch || '.' || g.tbl from (${GENERATED}) g
    where has_table_privilege('wb_app', g.oid, 'DELETE') or has_table_privilege('wb_app', g.oid, 'TRUNCATE')
    union all
    select s.nspname from pg_namespace s cross join unnest(array['anon', 'authenticated']) r(role)
    where s.nspname like 'data\\_%' and (has_schema_privilege(r.role, s.oid, 'USAGE') or has_schema_privilege(r.role, s.oid, 'CREATE'))
    union all
    select s.nspname || '.' || c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace
    cross join unnest(array['anon', 'authenticated']) r(role)
    cross join unnest(array['USAGE', 'SELECT', 'UPDATE']) p(priv)
    where s.nspname like 'data\\_%' and c.relkind = 'S' and has_sequence_privilege(r.role, c.oid, p.priv)`);
}

/**
 * The primary key is exactly `(id)` of type uuid; a unique index on exactly `(row_no)` (no predicate); the Inflow
 * partial unique index on `(_source_id, _external_key) where _external_key is not null`.
 */
async function keys(): Promise<string[]> {
  const GENERATED = await generated();
  const cols = (relid: string, idx: string) => `
    array(select a.attname::text from unnest(${idx}.indkey) with ordinality k(attnum, n)
          join pg_attribute a on a.attrelid = ${relid} and a.attnum = k.attnum order by k.n)`;
  return names(`
    select g.sch || '.' || g.tbl name
    from (${GENERATED}) g
    where not exists (
            select 1 from pg_index i where i.indrelid = g.oid and i.indisprimary
              and ${cols('g.oid', 'i')} = array['id']
              and (select atttypid from pg_attribute where attrelid = g.oid and attname = 'id') = 'uuid'::regtype)
       or not exists (
            select 1 from pg_index i where i.indrelid = g.oid and i.indisunique and i.indisvalid and i.indpred is null
              and ${cols('g.oid', 'i')} = array['row_no'])
       or not exists (
            select 1 from pg_index i where i.indrelid = g.oid and i.indisunique and i.indisvalid
              and ${cols('g.oid', 'i')} = array['_source_id', '_external_key']
              and pg_get_expr(i.indpred, i.indrelid) = '(_external_key IS NOT NULL)')`);
}

/**
 * Both row triggers are attached, enabled, row-level on insert and update: `wb_row_before` (BEFORE) runs
 * `private.row_before_write`, `wb_row_after` (AFTER) runs `private.row_after_write`.
 */
async function triggers(): Promise<string[]> {
  const GENERATED = await generated();
  // tgtype bits: 1 row, 2 before, 4 insert, 16 update
  const has = (name: string, fn: string, before: boolean) => `
    exists (select 1 from pg_trigger t where t.tgrelid = g.oid and t.tgname = '${name}' and not t.tgisinternal
              and t.tgenabled <> 'D' and t.tgfoid = '${fn}'::regproc
              and (t.tgtype & 1) = 1 and ((t.tgtype & 2) = 2) = ${before} and (t.tgtype & 4) = 4 and (t.tgtype & 16) = 16)`;
  return names(`
    select g.sch || '.' || g.tbl name from (${GENERATED}) g
    where not ${has('wb_row_before', 'private.row_before_write', true)}
       or not ${has('wb_row_after', 'private.row_after_write', false)}`);
}

/**
 * No generated column is an identity column or has a `nextval` default, except `row_no` with exactly
 * `nextval('<its schema>.s_<its table hex>'::regclass)` (Rev 7 H4).
 */
async function sequences(): Promise<string[]> {
  const GENERATED = await generated();
  return names(`
    select g.sch || '.' || g.tbl || '.' || a.attname name
    from (${GENERATED}) g
    join pg_attribute a on a.attrelid = g.oid and a.attnum > 0 and not a.attisdropped
    left join pg_attrdef d on d.adrelid = g.oid and d.adnum = a.attnum
    where a.attidentity <> ''
       or (a.attname = 'row_no'
           and pg_get_expr(d.adbin, d.adrelid) is distinct from format('nextval(%L::regclass)', g.sch || '.s_' || g.hex))
       or (a.attname <> 'row_no' and pg_get_expr(d.adbin, d.adrelid) ilike '%nextval%')`);
}

/**
 * Every sequence in a `data_%` schema is `s_<hex>` owned by `<stored physical_name>.row_no` (the table whose id hex is `<hex>`) of the same schema, or D's
 * `s_wf_<workflow hex>` (Rev 7 H4, Rev 7b F12).
 */
async function sequenceOwners(): Promise<string[]> {
  const REG = await registry();
  return names(`
    select s.nspname || '.' || c.relname name
    from pg_class c join pg_namespace s on s.oid = c.relnamespace
    where s.nspname like 'data\\_%' and c.relkind = 'S'
      and (c.relname !~ '^s_(wf_)?[0-9a-f]{32}$'
           or (c.relname ~ '^s_[0-9a-f]{32}$' and not exists (
                 select 1 from pg_depend dep
                 join pg_class t on t.oid = dep.refobjid
                 join pg_attribute a on a.attrelid = t.oid and a.attnum = dep.refobjsubid
                 where dep.classid = 'pg_class'::regclass and dep.objid = c.oid and dep.deptype = 'a'
                   and dep.refclassid = 'pg_class'::regclass
                   and t.relnamespace = c.relnamespace
                   and t.relname = (select r.phys from ${REG} r(sch, phys, hex) where r.sch = s.nspname and r.hex = substr(c.relname, 3))
                   and a.attname = 'row_no')))`);
}

/** The fixed columns of every generated table (`FIXED_COLUMN_KEYS` minus the Postgres system columns, plus the Inflow `_` columns). */
const FIXED_COLUMNS = ['id', 'row_no', 'created_at', 'created_by', 'updated_at', 'updated_by', 'version', 'archived_at', 'search_text', '_external_key', '_source_id', '_row_hash', '_last_seen_sync_run'];

/**
 * Strict relation names (readable-physical-names spec, Task 13): every relation in a `data_%` schema is a table whose name is its stored
 * `data_tables.physical_name`, or an id-based object: sequence `s_<hex>` / `s_wf_<hex>`, index `ix_<hex>[_kind]` / `ux_<hex>[_kind]` (a shadow index
 * adds `_n`), or a primary-key index named after its table. No `t_<hex>` (or any other) table name and nothing else is accepted.
 */
async function relations(): Promise<string[]> {
  const REG = await registry();
  return names(`
    select s.nspname || '.' || c.relname name
    from pg_class c join pg_namespace s on s.oid = c.relnamespace
    where s.nspname like 'data\\_%'
      and not (
        (c.relkind in ('r', 'p') and exists (select 1 from ${REG} r(sch, phys, hex) where r.sch = s.nspname and r.phys = c.relname))
        or (c.relkind = 'S' and c.relname ~ '^s_(wf_)?[0-9a-f]{32}$')
        or (c.relkind = 'i' and (c.relname ~ '^(ix|ux)_[0-9a-f]{32}(_[a-z_]+)?$'
             or exists (select 1 from pg_index i join pg_class t on t.oid = i.indrelid
                        where i.indexrelid = c.oid and i.indisprimary and t.relname || '_pkey' = c.relname)))
      )`);
}

/**
 * Strict column names: every column of a generated table is a fixed column, the `physical_name` of a live catalogue column of that table (its key),
 * the `d_<hex>` tombstone of a deleted column whose catalogue row is still there (not yet purged), or an `n_<hex>` shadow of a live column of that table
 * while its `wb_shadow_<hex>` trigger exists (an active shadow). `t_` / `c_` names (and any other) are reported.
 */
async function columns(): Promise<string[]> {
  const GENERATED = await generated();
  const cat = await adminSql<{ sch: string; tbl: string; col_id: string; physical_name: string; deleted: boolean }>(
    `select 'data_' || w.key sch, t.id::text tbl, c.id::text col_id, c.physical_name, c.deleted_at is not null deleted
     from public.data_columns c join public.data_tables t on t.id = c.table_id join public.workspaces w on w.id = t.workspace_id`,
  );
  const hex = (id: string) => id.replace(/-/g, '');
  const rel = cat.length
    ? `(values ${cat.map((r) => `(${lit(hex(r.tbl))}, ${lit(hex(r.col_id))}, ${lit(r.physical_name)}, ${r.deleted})`).join(', ')})`
    : `(select null::text, null::text, null::text, null::boolean where false)`;
  return names(`
    select g.sch || '.' || g.tbl || '.' || a.attname name
    from (${GENERATED}) g
    join pg_attribute a on a.attrelid = g.oid and a.attnum > 0 and not a.attisdropped
    where not (
      a.attname = any (array[${FIXED_COLUMNS.map(lit).join(', ')}])
      or (g.hex is not null and exists (
            select 1 from ${rel} k(tbl, col, phys, deleted)
            where k.tbl = g.hex and k.phys = a.attname
              and (not k.deleted or (k.deleted and a.attname = 'd_' || k.col))))
      or (g.hex is not null and a.attname ~ '^n_[0-9a-f]{32}$'
          and exists (select 1 from ${rel} k(tbl, col, phys, deleted) where k.tbl = g.hex and not k.deleted and k.col = substr(a.attname, 3))
          and exists (select 1 from pg_trigger t where t.tgrelid = g.oid and not t.tgisinternal and t.tgname = 'wb_shadow_' || substr(a.attname, 3)))
    )`);
}

export const lint = { rlsAndOwner, grants, keys, triggers, sequences, sequenceOwners, relations, columns };
