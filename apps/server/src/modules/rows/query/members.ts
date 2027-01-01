import { sql, type RawBuilder, type SqlBool, type Transaction } from 'kysely';

// The one place the workspace-membership rule for member labels lives: a profile is named, or matched by a value
// search, only when it has a `workspace_members` row of THIS workspace (profiles RLS alone would show anyone sharing
// any workspace with the reader).

/** `p` (public.profiles) has a membership row in workspace `ws`: member labels never name an outsider. */
export const memberOf = (ws: string): RawBuilder<SqlBool> =>
  sql<SqlBool>`exists (select 1 from public.workspace_members m where m.workspace_id = ${ws}::uuid and m.user_id = p.id)`;

/** Display names (profile full name, else email) of the members of workspace `ws` among `ids`; other ids are absent. */
export async function memberNames(tx: Transaction<any>, ws: string, ids: string[]): Promise<Map<string, string>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (ids.length === 0) return new Map();
  const r = await sql<{ id: string; name: string }>`
    select p.id, coalesce(nullif(p.full_name, ''), p.email) as name from public.profiles p
    where p.id = any(${ids}::uuid[]) and ${memberOf(ws)}`.execute(tx);
  return new Map(r.rows.map((p) => [p.id, p.name]));
}
