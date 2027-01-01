import type { JsonLogic, LinkRef, ListRowsResult, RowDTO, TableDTO } from "@wb/types";
import { encodeFilters, isUuid } from "@wb/types";
import { linkFilterItems } from "../logic/index.ts";

const PAGE = 50;
/** Server search needs at least this many characters (the grid's link picker has the same floor). */
const MIN_SEARCH = 3;

type Get = <T>(path: string, query?: Record<string, string>) => Promise<T>;

/** The title of a row: its title column, else its display id (as the grid's link editor does). */
function rowTitle(table: Pick<TableDTO, "columns" | "titleColumnId"> | undefined, r: RowDTO): string {
  const key = table?.columns.find((c) => c.id === table.titleColumnId)?.key;
  const v = key ? r.values[key] : null;
  return typeof v === "string" && v !== "" ? v : r.displayId;
}

/** The workspace's tables (id and key): a package can only write a table KEY in a link field's `rules.table` (ids are made at deploy), and the table routes take an id. */
type Tables = () => Promise<ReadonlyArray<{ id: string; key: string }>>;

async function tableIdOfKey(tables: Tables, key: string): Promise<string> {
  const hit = (await tables()).find((t) => t.key === key);
  if (!hit) throw new Error(`No table with the key "${key}" in this workspace`);
  return hit.id;
}

/**
 * The form's link search: rows of the target table by title text, narrowed by the field's resolved `link_filter` through the
 * row list's own `filters` (data, applied by the server; nothing is built into a query here). A filter this host can't express
 * is refused instead of ignored, so a picker never offers rows the field would reject.
 */
export function makeLinkOptions(get: Get, table: (tableId: string) => Promise<TableDTO>, tables?: Tables) {
  return async (target: string, q: string, filter?: JsonLogic): Promise<LinkRef[]> => {
    const tableId = isUuid(target) || !tables ? target : await tableIdOfKey(tables, target); // a host with no lookup passes ids through as before
    const items = filter === undefined ? [] : linkFilterItems(filter);
    if (items === null) throw new Error("This link filter can't be applied");
    const term = q.trim();
    const params: Record<string, string> = { limit: String(PAGE) };
    if (term.length >= MIN_SEARCH) params.search = term;
    if (items.length > 0) params.filters = encodeFilters(items);
    const [rows, meta] = await Promise.all([get<ListRowsResult>(`/v1/tables/${tableId}/rows`, params), table(tableId)]);
    return rows.rows.map((r) => ({ id: r.id, title: rowTitle(meta, r) }));
  };
}
