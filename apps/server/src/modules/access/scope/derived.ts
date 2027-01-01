import { Logger } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { JsonLogic } from '@wb/types';
import type { Actor, DerivedLists } from '../../../common/request-context';
import { scopeRefs } from './refs';

/** Caps on a derived actor list (`actor.reports.<key>` / `actor.team.<key>`, design ce-a5-reports-lookup.md §3). */
export const TEAM_MAX_DEPTH = 10;
export const TEAM_MAX_IDS = 1000;
/** The caps in force; tests lower them (a 1001-member workspace is not a fixture). */
export const derivedLimits = { maxDepth: TEAM_MAX_DEPTH, maxIds: TEAM_MAX_IDS };

const log = new Logger('DerivedLists');

interface Refs {
  actorReports: string[];
  actorTeam: string[];
}


/**
 * The lists a scope reads for one actor, resolved in the caller's transaction (workspace-scoped, active members only,
 * the actor excluded even through a cycle). A non-user actor gets `[]` for every list. Truncation (depth cap, id cap)
 * is nearest first, then id; each logs a warning (workspace id and key, never ids) and never errors.
 */
export async function resolveDerivedLists(tx: unknown, workspaceId: string, userId: string | null, refs: Refs): Promise<DerivedLists> {
  const truncated: DerivedLists['truncated'] = [];
  const one = async (list: 'reports' | 'team', key: string): Promise<[string, string[]]> => {
    if (userId === null) return [key, []];
    const r = await queryList(tx, workspaceId, userId, key, list === 'reports' ? 1 : derivedLimits.maxDepth);
    for (const cap of r.caps) truncated.push({ list, key, cap });
    return [key, r.ids];
  };
  const reports: [string, string[]][] = [];
  const team: [string, string[]][] = [];
  for (const key of refs.actorReports) reports.push(await one('reports', key));
  for (const key of refs.actorTeam) team.push(await one('team', key));
  // fromEntries defines own properties, so an attribute key like `__proto__` can never reach the prototype
  return { reports: Object.fromEntries(reports), team: Object.fromEntries(team), truncated };
}

async function queryList(tx: unknown, ws: string, userId: string, key: string, depth: number): Promise<{ ids: string[]; caps: ('depth' | 'ids')[] }> {
  const maxIds = derivedLimits.maxIds;
  const probe = depth > 1 ? depth + 1 : depth; // one extra level, only to learn whether the depth cap cut anything (direct reports have no depth cap)
  const r = await sql<{ ids: string[] | null; cut: boolean }>`
    with recursive t(user_id, depth, path) as (
      select m.user_id, 1, array[m.user_id]
      from public.workspace_members m
      where m.workspace_id = ${ws}::uuid and m.status = 'active' and m.user_id <> ${userId}::uuid
        and m.attributes ->> ${key} = ${userId}::text
      union all
      select m.user_id, t.depth + 1, t.path || m.user_id
      from t join public.workspace_members m
        on m.workspace_id = ${ws}::uuid and m.status = 'active' and m.attributes ->> ${key} = t.user_id::text
      where t.depth < ${probe}::int and m.user_id <> ${userId}::uuid and m.user_id <> all(t.path)
    ), kept as (
      select user_id, depth from t where depth <= ${depth}::int order by depth, user_id limit ${maxIds + 1}
    )
    select (select array_agg(user_id::text order by depth, user_id) from kept) as ids,
           exists (select 1 from t where depth = ${probe}::int and ${depth > 1}) as cut`.execute(tx as Kysely<unknown>);
  const row = r.rows[0];
  let ids = row?.ids ?? [];
  const caps: ('depth' | 'ids')[] = [];
  if (ids.length > maxIds) {
    ids = ids.slice(0, maxIds);
    caps.push('ids');
    log.warn(`derived list truncated at ${maxIds} ids (workspace ${ws}, key ${key})`);
  }
  if (depth > 1 && row?.cut) {
    caps.push('depth');
    log.warn(`derived list cut at depth ${depth} (workspace ${ws}, key ${key})`);
  }
  return { ids, caps };
}

/** The actor with the derived lists the given rules read, resolved in `tx`; the actor itself when none reads one. */
export async function actorWithDerivedLists(tx: unknown, workspaceId: string, actor: Actor, rules: readonly (JsonLogic | null | undefined)[]): Promise<Actor> {
  const reports = new Set<string>();
  const team = new Set<string>();
  for (const rule of rules) {
    if (rule == null) continue;
    const refs = scopeRefs(rule);
    refs.actorReports.forEach((k) => reports.add(k));
    refs.actorTeam.forEach((k) => team.add(k));
  }
  if (reports.size === 0 && team.size === 0) return actor;
  return { ...actor, derived: await resolveDerivedLists(tx, workspaceId, actor.userId, { actorReports: [...reports], actorTeam: [...team] }) };
}
