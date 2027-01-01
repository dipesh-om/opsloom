import { PlatformError } from '../../common/errors';
import { tableFilePath } from '../../common/storage/storage.service';

/** `<ws>/<table>/<row>/<uuidv7>-<safeName(name)>` (A's `tableFilePath`, the one path builder for bucket `table-files`). */
export function attachmentPath(ws: string, tableId: string, rowId: string, name: string): string {
  return tableFilePath(ws, tableId, rowId, name);
}

/**
 * Shape of the one segment after the row folder: what `attachmentPath` produces, and nothing else: a lower-case UUID,
 * a dash, then `safeName` output (ASCII letters, digits, `.`, `_`, `-`). Everything else (percent signs, unicode
 * slashes and dots, backslashes, spaces, control characters) fails here, so no encoding trick can reach Storage.
 */
const OBJECT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[A-Za-z0-9._-]{1,120}$/;

const bad = (): PlatformError => new PlatformError('bad_path', 'The upload path does not belong to this row');

/**
 * Decodes `raw` exactly once (`decodeURIComponent`; malformed -> `bad_path`), then checks that it is
 * `<ws>/<table>/<row>/<one object segment>` with the exact ids of this row. Returns the decoded path, which is the
 * only form that is stored or handed to Storage; a double-encoded path (`%252e`) stays `%2e` after the one decode and
 * fails the segment shape.
 */
export function assertRowFolder(raw: string, ws: string, tableId: string, rowId: string): string {
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    throw bad();
  }
  const parts = path.split('/');
  if (parts.length !== 4) throw bad();
  const [w, t, r, object] = parts as [string, string, string, string];
  if (w !== ws.toLowerCase() || t !== tableId.toLowerCase() || r !== rowId.toLowerCase()) throw bad();
  if (!OBJECT.test(object) || object.includes('..')) throw bad();
  return path;
}

/** The display-name part of a stored path (after the uuid and dash). */
export function objectFileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1 + 37);
}

/**
 * `assertRowFolder` for a caller that only knows the workspace: `<ws>/<table>/<row>/<one object segment>` with `ws` exact
 * and the table and row ids of the right shape. Returns the decoded path (the only form handed to Storage).
 */
export function assertWorkspaceObject(raw: string, ws: string): string {
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    throw bad();
  }
  const parts = path.split('/');
  if (parts.length !== 4) throw bad();
  const [w, t, r, object] = parts as [string, string, string, string];
  const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (w !== ws.toLowerCase() || !id.test(t) || !id.test(r) || !OBJECT.test(object) || object.includes('..')) throw bad();
  return path;
}
