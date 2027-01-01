// Unit-test support for scope specs (Tasks 8, 10–13 reuse it). Not imported by production code.
import { createHash, randomUUID } from 'node:crypto';
import type { ColumnDTO, ColumnType, TableMeta } from '@wb/types';
import type { Actor } from '../../../common/request-context';

export const FIXTURE_WORKSPACE_ID = '0190a000-0000-7000-8000-000000000001';
const FIXTURE_USER_ID = '0190a000-0000-7000-8000-0000000000a1';

type MetaColumn = ColumnDTO & { physicalName: string };

/** A deterministic UUID for a fixture name (tables are addressed by key in tests, so links can resolve). */
function fixtureId(name: string): string {
  const h = createHash('sha256').update(`wb-fixture:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const hex = (uuid: string) => uuid.replaceAll('-', '');

/** One column of a TableMeta; `physicalName` defaults to `c_<uuid hex>` (spec §2.4). */
export function col(key: string, type: ColumnType, extra: Partial<MetaColumn> = {}): MetaColumn {
  const id = extra.id ?? randomUUID();
  return {
    id,
    tableId: extra.tableId ?? fixtureId('table'),
    key,
    label: key,
    type,
    position: 0,
    required: false,
    unique: false,
    defaultValue: null,
    options: {},
    rules: {},
    width: null,
    hidden: false,
    isSystem: false,
    linkTableId: null,
    linkOnDelete: null,
    statusWorkflowId: null,
    deletedAt: null,
    indexStatus: 'ready',
    calc: null,
    calcStatus: null,
    calcHiddenOverride: false,
    physicalName: key,
    ...extra,
  };
}

const SYSTEM: [string, ColumnType][] = [
  ['row_no', 'auto_number'],
  ['created_at', 'created_at'],
  ['updated_at', 'updated_at'],
  ['created_by', 'created_by'],
  ['updated_by', 'updated_by'],
];

export type ColumnSpec = ColumnType | { link: string /* linked table fixture key */ };

/**
 * A TableMeta shaped like A's `TableCatalog.load`: system columns (physical name = key) plus one `c_<uuid>` column per
 * entry. `{link: 'vendors'}` makes a link column to the table fixture keyed `vendors` (ids are derived from the key, so
 * `tableMetaFixture({...}, {key: 'vendors'})` is that table).
 */
export function tableMetaFixture(
  columns: Record<string, ColumnSpec>,
  opts: { key?: string; workspaceId?: string } = {},
): TableMeta {
  const key = opts.key ?? 'orders';
  const workspaceId = opts.workspaceId ?? FIXTURE_WORKSPACE_ID;
  const tableId = fixtureId(`${workspaceId}:${key}`);
  const cols: MetaColumn[] = SYSTEM.map(([k, t], i) =>
    col(k, t, { tableId, physicalName: k, isSystem: true, position: i, id: fixtureId(`${tableId}:${k}`) }),
  );
  Object.entries(columns).forEach(([k, spec], i) => {
    const id = fixtureId(`${tableId}:${k}`);
    cols.push(
      typeof spec === 'string'
        ? col(k, spec, { tableId, id, position: SYSTEM.length + i })
        : col(k, 'link', {
            tableId,
            id,
            position: SYSTEM.length + i,
            linkTableId: fixtureId(`${workspaceId}:${spec.link}`),
            linkOnDelete: 'set_null',
          }),
    );
  });
  return {
    table: {
      id: tableId,
      workspaceId,
      moduleId: fixtureId(`${workspaceId}:module`),
      key,
      name: key,
      singularName: key,
      icon: null,
      color: null,
      position: 0,
      recordPrefix: key.slice(0, 3).toUpperCase(),
      titleColumnId: null,
      settings: {},
      archivedAt: null,
      ddlInProgress: false,
      columns: cols,
      workflows: [],
      checks: [],
    },
    schema: 'data_x',
    physicalName: key,
    columnsByKey: new Map(cols.map((c) => [c.key, c])),
    schemaVersion: 3,
    hasRowSubscribers: false,
    rowSequence: `data_x.s_${key}`,
  };
}

export function actorFixture(partial: Partial<Actor> = {}): Actor {
  return { kind: 'user', userId: FIXTURE_USER_ID, roles: ['member'], attributes: {}, ...partial };
}
