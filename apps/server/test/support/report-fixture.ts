import { type TableMeta } from '@wb/types';
import { adminSql } from './db';
import { colReq, grantPermissionRole, makeTable, makeWorkspace, toTableMeta } from './factories';

// A ready report without the compiler (Task 20 is not on this branch): a report row, a hand-made materialised view and its
// wrapper view, in the shape of report-sql.ts's swap (view owned by the admin connection, `grant select` to wb_app on the view only).

export interface ReportFixture {
  ws: string;
  schema: string;
  trips: TableMeta;
  tripsId: string;
  /** Inserts a ready report over `trips` (dimensions hub, grade; measure n) and returns its id. */
  makeReport(
    key: string,
    over?: { status?: string; matview?: boolean; select?: string; definition?: (col: (key: string) => string, tableId: string) => Record<string, unknown>; unique?: string },
  ): Promise<string>;
}

/** Sixteen rows: five hubs x three grades with the measure `n` tied across many rows, plus one null-hub row. */
const MATVIEW_SELECT = `select ('H' || h)::text as hub, g::text as grade, (1 + (h + ascii(g)) % 3)::bigint as n
  from generate_series(1, 5) h, unnest(array['A', 'B', 'C']) g union all select null::text, 'A'::text, 2::bigint`;

export async function reportFixture(owner: 'alice', members: Parameters<typeof makeWorkspace>[1]): Promise<ReportFixture> {
  const ws = (await makeWorkspace(owner, members)).id;
  await adminSql(`update public.workspaces set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{reports}', '{"enabled":true}'::jsonb) where id = $1`, [ws]);
  const table = await makeTable(ws, owner, 'trips', [colReq('text', { key: 'hub' }), colReq('text', { key: 'grade' }), colReq('number', { key: 'km' })]);
  const trips = await toTableMeta(table);
  const col = (k: string) => trips.columnsByKey.get(k)!.id;
  return {
    ws,
    schema: trips.schema,
    trips,
    tripsId: table.id,
    async makeReport(key, over = {}) {
      const def = over.definition?.(col, table.id) ?? {
        version: 1,
        source: { kind: 'table', tableId: table.id },
        joins: [],
        filters: [],
        dimensions: [
          { key: 'hub', label: 'Hub', ref: col('hub') },
          { key: 'grade', label: 'Grade', ref: col('grade') },
        ],
        measures: [{ key: 'n', label: 'N', fn: 'count' }],
      };
      const [r] = await adminSql<{ id: string }>(
        `insert into public.reports (workspace_id, key, name, definition, live_definition, live_hash, status, source_table_ids, last_refresh_at, last_refresh_rows)
         values ($1, $2, $2, $3::jsonb, $3::jsonb, 'h', $4, $5::uuid[], now(), 16) returning id`,
        [ws, key, JSON.stringify(def), over.status ?? 'ready', `{${table.id}}`],
      );
      if (over.matview !== false) {
        const s = `"${trips.schema}"`;
        await adminSql(`create materialized view ${s}."r_${key}" as ${over.select ?? MATVIEW_SELECT}`);
        await adminSql(`create unique index "r_${key}__u" on ${s}."r_${key}" (${over.unique ?? 'hub, grade'}) nulls not distinct`);
        await adminSql(`create view ${s}."r_${key}__v" as select * from ${s}."r_${key}" where (select private.is_member('${ws}'::uuid))`);
        await adminSql(`revoke all on ${s}."r_${key}", ${s}."r_${key}__v" from public, wb_app`);
        await adminSql(`grant select on ${s}."r_${key}__v" to wb_app`);
        // what the swap records for a build made with blanking: the fixture's view says it in its own __kb / __km columns
        const has = await adminSql<{ n: string }>(`select count(*) n from pg_attribute where attrelid = '${s}."r_${key}"'::regclass and attname in ('__kb', '__km') and not attisdropped`);
        if (Number(has[0]!.n) === 2) {
          await adminSql(
            `update public.reports set built_blank = (select jsonb_build_object('k', min("__kb"), 'keys', coalesce(to_jsonb(string_to_array(nullif(min("__km"), ''), ',')), '[]'::jsonb)) from ${s}."r_${key}" having count(*) > 0) where id = $1`,
            [r.id],
          );
        }
      }
      return r.id;
    },
  };
}

/** `report_access` rows for `roleKey` (replaces any). */
export const grantReport = (ws: string, reportId: string, roleKey: string, actions: string[]) =>
  adminSql(
    `insert into public.report_access (workspace_id, report_id, role_key, actions) values ($1, $2, $3, $4::text[])
     on conflict (workspace_id, report_id, role_key) do update set actions = excluded.actions`,
    [ws, reportId, roleKey, actions],
  );

export { grantPermissionRole };
