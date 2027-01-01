// LEGACY fallback, deleted with the baseline (Part 2): wipes a Supabase-stack database in place. A Supabase
// database cannot be dropped and recreated (its services hold connections), and its postgres role is not a
// superuser, so this connects as the stack's admin role. scripts/db.mjs uses it only when the target cluster has
// that role; a plain Postgres 17 database is created fresh instead.
import { wipePlan, dropSchema } from './wipe.mjs';

export const legacyAdminUrl = (dbUrl) => process.env.DB_ADMIN_URL || dbUrl.replace('//postgres:', '//' + 'supabase_admin' + ':');

// Wipes every app schema, every data_<ws> schema (one transaction each) and the storage rows.
export async function hasLegacyAdminRole(c) {
  const { rows } = await c.query(`select 1 from pg_roles where rolname = 'supabase_admin'`);
  return rows.length > 0;
}

export async function legacyWipe(a) {
  // per-workspace generated table schemas (data_<ws>): a wipe deletes every workspace, so none may survive
  // (tests create them and nothing else drops them; leftovers trip generated_schema_lint). One schema per
  // transaction: a single transaction over all of them exhausts the lock table ("out of shared memory").
  // Before `drop schema private`, which the data_ schemas may depend on.
  const { rows: schemas } = await a.query(`select nspname from pg_namespace where nspname like 'data\\_%' order by 1`);
  for (const step of wipePlan(schemas.map((r) => r.nspname))) {
    if ((await dropSchema(a, step)) === 'tables') console.log(`  ${step.schema}: dropped table by table (lock limit)`);
  }
  await a.query('begin');
  await a.query(`
    set local session_replication_role = replica;
    drop schema if exists private cascade;
    do $$ declare r record; begin
      for r in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'public' and c.relkind in ('r','p','v','m','f') loop
        execute format('drop table if exists public.%I cascade', r.relname);
        execute format('drop view if exists public.%I cascade', r.relname);
      end loop;
      for r in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
               where n.nspname = 'public' and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e') loop
        execute format('drop function if exists %s cascade', r.sig);
      end loop;
      for r in select t.typname from pg_type t join pg_namespace n on n.oid = t.typnamespace
               where n.nspname = 'public' and t.typtype in ('e','d','c') and not exists (select 1 from pg_depend d where d.objid = t.oid and d.deptype = 'e')
                 and not exists (select 1 from pg_class c where c.reltype = t.oid) loop
        execute format('drop type if exists public.%I cascade', r.typname);
      end loop;
    end $$;
    delete from storage.objects;
    delete from storage.buckets;
    delete from vault.secrets;
    -- a fresh stack has no migration history yet (migrate() creates it)
    do $$ begin
      if to_regclass('supabase_migrations.schema_migrations') is not null then
        truncate supabase_migrations.schema_migrations;
      end if;
    end $$;
  `);
  await a.query('commit');
  // outside the replica transaction, so the FK cascades clear auth.identities/sessions too
  await a.query('begin');
  await a.query(`
    do $$ begin
      if to_regclass('identity.users') is not null then
        delete from identity.users;
        delete from identity.verifications;
        delete from identity.rate_limits;
      end if;
      if to_regclass('auth.users') is not null then
        delete from auth.users;
        delete from auth.identities;  -- orphans left by earlier resets that deleted users in replica mode
      end if;
    end $$;
  `);
  await a.query('commit');
}
