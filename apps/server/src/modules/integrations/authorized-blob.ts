import type { Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import type { Actor } from '../../common/request-context';
import { assertRowFolder } from '../collab/attachment-path';
import { heldFiles } from '../rows/held-files';
import type { RowFileReader } from './row-file-cells';

// CE-I4: the only way to name a stored file in an outbound multipart request. The transport reads whatever blob it is
// handed, so authorisation cannot be a convention: `NativeRequest.multipart.files[].blob` is typed `AuthorizedBlob` and the
// transport also checks at runtime that the object was minted here (a plain `{bucket, path}` is refused even if a cast
// gets one past the compiler). Minting needs a transaction and a row the caller was already allowed to view.

declare const authorizedBlob: unique symbol;
/** A `table-files` object the current caller may send to a vendor. Only `authorizeRowFile` makes one. */
export type AuthorizedBlob = { readonly bucket: 'table-files'; readonly path: string } & { readonly [authorizedBlob]: true };

const MINTED = new WeakSet<object>();

export function isAuthorizedBlob(x: unknown): x is AuthorizedBlob {
  return typeof x === 'object' && x !== null && MINTED.has(x);
}

const denied = (): PlatformError => new PlatformError('not_found', 'Not found');

/**
 * The file `path` of the row `rowRef`, for a caller who may already view that row. The same bar as the download route: the
 * path sits in that row's own folder, `row_file_uploads` holds the record issued for it (which names the file column), the
 * caller can read that column, and the row's STORED cell still holds the path. So a hidden column's photo, a replaced or
 * removed photo, an abandoned or someone else's pending upload, and any path of another row, table or workspace is never
 * minted. Every failure is the same generic `not_found`.
 *
 * Not covered yet (refused): a call with no `rowRef` (a create form's pending upload) has no row to authorise against.
 */
export async function authorizeRowFile(
  tx: Transaction<DB>,
  reader: RowFileReader,
  actor: Actor,
  workspaceId: string,
  rowRef: { tableId: string; rowId: string } | undefined,
  rawPath: unknown,
): Promise<AuthorizedBlob> {
  if (!rowRef || typeof rawPath !== 'string') throw denied();
  let path: string;
  try {
    path = assertRowFolder(rawPath, workspaceId, rowRef.tableId, rowRef.rowId);
  } catch {
    throw denied();
  }
  const rec = await tx
    .selectFrom('row_file_uploads')
    .select('column_id')
    .where('workspace_id', '=', workspaceId)
    .where('table_id', '=', rowRef.tableId)
    .where('row_id', '=', rowRef.rowId)
    .where('path', '=', path)
    .executeTakeFirst();
  if (!rec) throw denied();
  const cell = await reader.heldCell(tx, actor, workspaceId, rowRef, rec.column_id);
  if (!cell || !heldFiles(cell.value).some((f) => f?.path === path)) throw denied();
  const blob = Object.freeze({ bucket: 'table-files' as const, path }) as AuthorizedBlob;
  MINTED.add(blob);
  return blob;
}
