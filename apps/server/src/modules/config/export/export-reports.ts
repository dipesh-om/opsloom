import type { ReportFile } from '@wb/config-format';
import type { ColumnType } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { catalogOf, toKeyForm, type CatalogTable, type ResolvedDefinition } from '../../reports/definition';
import { byText, fit, keepFilters, type Live, type Omitted } from './export-common';
import type { IdKeys } from './id-keys';

type Json = Record<string, unknown>;

/**
 * The stored definition without the filters that name a person or a link column, or hold an id, an email address or a phone number (the same
 * policy as the views export: a filter only narrows what a report counts, so a report without it still reads). A column that the rows export drops (masked, restricted, personal type) loses its filters too. A column that no longer exists
 * keeps its filter: that is a problem `toKeyForm` reports, and the report is then left out.
 */
function withoutPersonalFilters(def: ResolvedDefinition, catalog: ReturnType<typeof catalogOf>, live: Live): ResolvedDefinition {
  const tableOfAlias = new Map<string, CatalogTable | undefined>([['source', catalog.byId(def.source.tableId)]]);
  for (const j of def.joins) tableOfAlias.set(j.as, catalog.byId(j.tableId));
  const infoOf = (ref: string): { type: string; never: boolean } | undefined => {
    const dot = ref.indexOf('.');
    const alias = dot < 0 ? 'source' : ref.slice(0, dot);
    const col = dot < 0 ? ref : ref.slice(dot + 1);
    if (alias === 'state' || col === 'id') return { type: 'system', never: false };
    const c = tableOfAlias.get(alias)?.columns.find((x) => x.id === col);
    return c === undefined ? undefined : { type: c.type, never: live.columns.get(c.id)?.never ?? false };
  };
  const keep = (items: ResolvedDefinition['filters']): ResolvedDefinition['filters'] => keepFilters(items, infoOf, () => true);
  return {
    ...def,
    filters: keep(def.filters ?? []),
    measures: (def.measures ?? []).map((m) => ('where' in m && m.where ? { ...m, where: keep(m.where) } : m)) as ResolvedDefinition['measures'],
  };
}

/**
 * Reports by key: the live definition (the draft when the report was never built), turned from ids to keys against the live tables. A report
 * that reads an archived table or a deleted column has no key form that resolves, so it is left out (the format has no place for a broken
 * report, listed in `omitted`); deleted reports are not exported. Access grants and measure floors are written for the roles the package carries.
 */
export async function exportReports(tx: Transaction<DB>, ws: string, ik: IdKeys, live: Live): Promise<{ reports: Record<string, ReportFile>; omitted: Omitted[] }> {
  const columns = (
    await sql<{ id: string; key: string; table_id: string; type: string; link_table_id: string | null }>`
      select id, key, table_id, type, link_table_id from public.data_columns where workspace_id = ${ws}::uuid and deleted_at is null`.execute(tx)
  ).rows;
  const catalog = catalogOf(
    [...live.tables].map(([id, key]): CatalogTable => ({
      id,
      key,
      canView: true,
      columns: columns.filter((c) => c.table_id === id).map((c) => ({ id: c.id, key: c.key, type: c.type as ColumnType, linkTableId: c.link_table_id })),
    })),
  );

  const reports = (
    await sql<{ id: string; key: string; name: string; description: string | null; definition: Json; live_definition: Json | null; schedule_cron: string | null; refresh_on_change: boolean; debounce_seconds: number }>`
      select id, key, name, description, definition, live_definition, schedule_cron, refresh_on_change, debounce_seconds
        from public.reports where workspace_id = ${ws}::uuid and deleted_at is null order by key`.execute(tx)
  ).rows;
  const grants = (await sql<{ report_id: string; role_key: string; actions: string[] }>`select report_id, role_key, actions from public.report_access where workspace_id = ${ws}::uuid`.execute(tx)).rows;
  const overrides = (
    await sql<{ report_id: string; measure_key: string; role_key: string; k_min: number | null }>`
      select report_id, measure_key, role_key, k_min from public.report_measure_overrides where workspace_id = ${ws}::uuid`.execute(tx)
  ).rows;

  const out: Record<string, ReportFile> = {};
  const omitted: Omitted[] = [];
  for (const r of reports) {
    const key = toKeyForm(withoutPersonalFilters((r.live_definition ?? r.definition) as unknown as ResolvedDefinition, catalog, live), catalog);
    if (key.problems.length > 0) {
      omitted.push({ kind: 'report', key: r.key, reason: 'key_form' });
      continue;
    }
    const g = grants
      .filter((x) => x.report_id === r.id && x.role_key !== 'owner' && x.role_key !== 'admin' && ik.hasRole(x.role_key))
      .map((x) => ({ role: x.role_key, actions: [...x.actions].sort(byText) }))
      .sort((a, b) => byText(a.role, b.role));
    const o = overrides
      .filter((x) => x.report_id === r.id && x.role_key !== 'owner' && x.role_key !== 'admin' && ik.hasRole(x.role_key))
      .map((x) => ({ measure: x.measure_key, role: x.role_key, kMin: x.k_min }))
      .sort((a, b) => byText(a.measure, b.measure) || byText(a.role, b.role));
    out[r.key] = fit<ReportFile>(
      'report',
      {
        key: r.key,
        name: r.name,
        ...(r.description !== null ? { description: r.description } : {}),
        definition: key.definition,
        schedule: r.schedule_cron,
        refreshOnChange: r.refresh_on_change,
        debounceSeconds: Number(r.debounce_seconds),
        ...(g.length > 0 || o.length > 0 ? { access: { grants: g, overrides: o } } : {}),
      },
      `report ${r.key}`,
    );
  }
  return { reports: out, omitted };
}
