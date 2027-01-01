// Schema fingerprint of a database (CLEAN2 Task 1): one line per column, function, trigger, index and RLS policy in the platform
// schemas. A release dump carries the fingerprint of the schema it was built with, and the live restore compares it after pg_restore.
import crypto from 'node:crypto';

const SCHEMAS = "('public', 'private', 'identity', 'extensions')";

/** Rows of `{ line }`, one per object. The order does not matter: `fingerprint` sorts. */
export const FINGERPRINT_SQL = `
select 'column ' || n.nspname || '.' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
  || case when a.attnotnull then ' not null' else '' end || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') as line
from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
where n.nspname in ${SCHEMAS} and c.relkind in ('r', 'p', 'v', 'm') and a.attnum > 0 and not a.attisdropped
union all
select 'function ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' || md5(p.prosrc)
  || ' secdef=' || p.prosecdef || ' vol=' || p.provolatile::text || ' config=' || coalesce(array_to_string(p.proconfig, ','), '')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname in ${SCHEMAS}
  and not exists (select 1 from pg_depend dp where dp.objid = p.oid and dp.deptype = 'e')
union all
select 'constraint ' || n.nspname || '.' || c.relname || ' ' || k.conname || ' ' || pg_get_constraintdef(k.oid)
from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
where n.nspname in ${SCHEMAS}
union all
select 'enum ' || n.nspname || '.' || t.typname || ' ' || e.enumsortorder::text || ' ' || e.enumlabel
from pg_enum e join pg_type t on t.oid = e.enumtypid join pg_namespace n on n.oid = t.typnamespace
where n.nspname in ${SCHEMAS}
union all
select 'sequence ' || n.nspname || '.' || c.relname || ' ' || format_type(s.seqtypid, null) || ' start ' || s.seqstart || ' inc ' || s.seqincrement
  || ' min ' || s.seqmin || ' max ' || s.seqmax || ' cycle ' || s.seqcycle
from pg_sequence s join pg_class c on c.oid = s.seqrelid join pg_namespace n on n.oid = c.relnamespace
where n.nspname in ${SCHEMAS}
union all
select 'view ' || n.nspname || '.' || c.relname || ' ' || md5(pg_get_viewdef(c.oid))
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname in ${SCHEMAS} and c.relkind in ('v', 'm')
union all
select 'trigger ' || n.nspname || '.' || c.relname || ' ' || pg_get_triggerdef(t.oid)
from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
where n.nspname in ${SCHEMAS} and not t.tgisinternal
union all
select 'index ' || schemaname || '.' || tablename || ' ' || indexdef
from pg_indexes where schemaname in ${SCHEMAS}
union all
select 'policy ' || schemaname || '.' || tablename || ' ' || policyname || ' ' || permissive || ' ' || cmd || ' ' || array_to_string(roles, ',')
  || ' using ' || coalesce(qual, '') || ' check ' || coalesce(with_check, '')
from pg_policies where schemaname in ${SCHEMAS}
order by 1`;

/** sha256 hex over the sorted lines joined by a newline. */
export function fingerprint(lines) {
  return crypto.createHash('sha256').update([...lines].sort().join('\n')).digest('hex');
}

/** `+ line` for a line only in b, `- line` for a line only in a; at most 50 entries. */
export function fingerprintDiff(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  return [...[...sa].filter((l) => !sb.has(l)).sort().map((l) => `- ${l}`), ...[...sb].filter((l) => !sa.has(l)).sort().map((l) => `+ ${l}`)].slice(0, 50);
}
