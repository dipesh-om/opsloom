// Browser helpers for file cells and form file fields. Bytes go to Google Cloud Storage through a signed POST policy the
// platform issues (`POST /v1/tables/:id/files/upload-url`) and come back through a short-lived signed URL the platform
// issues after a read-access check (`GET /v1/tables/:id/rows/:rowId/files/download-url`). The browser never signs anything.
import type { FileRef, SignedUploadDTO } from "@wb/types";
import type { PlatformClient } from "./platform/client.ts";
import { uploadSigned } from "./storage-upload.ts";

export type StoredFile = FileRef;

/**
 * Uploads one file for a file column of a row and returns its stored value. `rowId` is the id of an existing row, or a
 * fresh uuid v7 the row will be created with (the new-row form makes it when it opens). The server records the upload
 * for that column and row; the row write (or form submit) then proves the file with that record.
 */
export async function uploadFieldFile(platform: PlatformClient, tableId: string, rowId: string, columnId: string, file: File): Promise<StoredFile> {
  const signed = await platform.post<SignedUploadDTO>(`/v1/tables/${tableId}/files/upload-url`, {
    columnId,
    rowId,
    name: file.name,
    size: file.size,
    mime: file.type,
  });
  await uploadSigned(signed, file);
  return { path: signed.path, name: file.name, size: file.size, mime: file.type };
}

/** The window a file is opened in (the browser's `window` by default; a test passes its own). */
export type FileOpener = { open(url: string, target: string): { opener: unknown; location: { href: string }; close(): void } | null; location: { assign(url: string): void } };

/**
 * Opens a file of a file cell in a new tab through the platform's download route. The tab is opened synchronously inside
 * the click handler (so popup blockers allow it) and pointed at the signed URL once it arrives; closed on failure.
 */
export async function openStoredFile(
  platform: PlatformClient,
  where: { tableId: string; rowId: string; columnId: string; path: string },
  opener: FileOpener = window as unknown as FileOpener,
): Promise<void> {
  const win = opener.open("", "_blank");
  if (win) win.opener = null;
  let url: string;
  try {
    ({ url } = await platform.get<{ url: string; expiresAt: string }>(`/v1/tables/${where.tableId}/rows/${where.rowId}/files/download-url`, {
      column: where.columnId,
      path: where.path,
    }));
  } catch {
    win?.close();
    return;
  }
  if (win) win.location.href = url;
  else opener.location.assign(url);
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The browser pieces `saveBlob` uses (a test passes its own). */
export type BlobSaveEnv = {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  createAnchor(): { href: string; download: string; click(): void; remove(): void };
  append(a: unknown): void;
  later(fn: () => void, ms: number): void;
};

const browserSaveEnv = (): BlobSaveEnv => ({
  createObjectURL: (b) => URL.createObjectURL(b),
  revokeObjectURL: (u) => URL.revokeObjectURL(u),
  createAnchor: () => document.createElement("a"),
  append: (a) => document.body.appendChild(a as Node),
  later: (fn, ms) => void setTimeout(fn, ms),
});

/** Saves a fetched blob as a file download (blob URL, hidden anchor click, revoke after 10 s so the download has started). */
export function saveBlob(blob: Blob, name: string, env: BlobSaveEnv = browserSaveEnv()): void {
  const url = env.createObjectURL(blob);
  const a = env.createAnchor();
  a.href = url;
  a.download = name;
  env.append(a);
  a.click();
  a.remove();
  env.later(() => env.revokeObjectURL(url), 10_000);
}
