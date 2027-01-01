/** True when `path` sits in this row's own folder (`<ws>/<table>/<row>/...`, ids lower-cased as stored) with no traversal. */
export function isRowFilePath(path: string, workspaceId: string, tableId: string, rowId: string): boolean {
  if (path.includes('..')) return false;
  return path.toLowerCase().startsWith(`${workspaceId}/${tableId}/${rowId}/`.toLowerCase());
}

/** RFC 9562 UUIDv7: version nibble `7`, variant nibble `8`-`b` (Task 15's `POST .../files/upload-url`). */
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isUuidV7(v: string): boolean {
  return UUID_V7_RE.test(v);
}
