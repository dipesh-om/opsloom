import type { Page, TaskDTO } from "@wb/types";
import { waitingRowIds } from "@wb/core/table-grid/waiting";

/** The server takes at most this many ids in `rowIds`; the read also stops once this many rows wait. */
export const MAX_WAITING_ROWS = 1000;
const PAGE = 200;

type Get = (path: string, query: Record<string, string>) => Promise<Page<TaskDTO>>;

/**
 * Every task of the signed-in user on one table, from `my-tasks?table=` read page by page: the whole table, not the first 200 tasks
 * of the workspace. One request per page of 200, none per row. `truncated`: more than `MAX_WAITING_ROWS` rows wait, so the read stopped.
 * `noEngine` says an error means no engine is deployed yet (nothing waits).
 */
export async function readTableTasks(get: Get, workspaceId: string, tableId: string, noEngine: (err: unknown) => boolean = () => false): Promise<{ items: TaskDTO[]; truncated: boolean }> {
  const items: TaskDTO[] = [];
  let before: string | undefined;
  try {
    for (;;) {
      const page = await get(`/v1/workspaces/${workspaceId}/my-tasks`, { table: tableId, limit: String(PAGE), ...(before ? { before } : {}) });
      items.push(...page.items);
      before = page.nextCursor ?? undefined;
      if (!before || waitingRowIds(items, tableId).length >= MAX_WAITING_ROWS) break;
    }
  } catch (err) {
    if (noEngine(err)) return { items: [], truncated: false };
    throw err;
  }
  return { items, truncated: before !== undefined || waitingRowIds(items, tableId).length > MAX_WAITING_ROWS };
}

/**
 * Whether the grid reads the table's own tasks. The shell's first page (200 tasks) already holds every task of the workspace when it has no
 * more pages, so the lookup from it is complete and the extra request is saved; with more pages, or for the "Waiting on me" filter (which
 * needs the whole table's row ids), the table is read. Nothing is read in a "view as" preview or before the shell page is known.
 */
export function tableReadNeeded(s: { previewing: boolean; waitingFilterOn: boolean; shellHasMore: boolean | undefined }): boolean {
  return !s.previewing && (s.waitingFilterOn || s.shellHasMore === true);
}

/** The tasks the grid's waiting lookup is built from: the table's own once that read has landed, else the shell's first page. */
export function lookupItems(s: { tableRead: boolean; tableItems: TaskDTO[] | undefined; shellItems: TaskDTO[] | undefined }): TaskDTO[] {
  return (s.tableRead ? s.tableItems : undefined) ?? s.shellItems ?? [];
}
