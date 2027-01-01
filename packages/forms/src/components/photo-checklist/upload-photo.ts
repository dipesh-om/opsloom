import { PlatformHttpError, type PhotoRef, type SignedUploadDTO } from "@wb/types";
import type { PlatformClient } from "@wb/core/platform/client";
import { uploadSigned } from "@wb/core/storage-upload";
import { RetryAfterError } from "./upload-queue.ts";

/** The column and row a checklist's photos upload for (and are opened from). */
export type PhotoTarget = { tableId: string; rowId: string; columnId: string };

/**
 * Uploads one photo for a photo checklist column of a row through the platform's signed-upload route (the same one
 * file fields use) and returns its reference. The server records the upload for that column and row; the row write
 * proves the photo with that record. Throws an Error with a message fit to show.
 */
export async function uploadPhoto(platform: PlatformClient, target: PhotoTarget, file: File, signal: AbortSignal): Promise<PhotoRef> {
  const signed = await platform
    .post<SignedUploadDTO>(`/v1/tables/${target.tableId}/files/upload-url`, {
      columnId: target.columnId,
      rowId: target.rowId,
      name: file.name,
      size: file.size,
      mime: file.type,
    })
    .catch((e: unknown) => {
      // a 429 is refused before the handler ran, so the queue may run the upload once more after the Retry-After
      if (e instanceof PlatformHttpError && e.status === 429) throw RetryAfterError.fromSeconds((e.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds, e.message);
      throw new Error(e instanceof PlatformHttpError ? e.message : "The upload failed.");
    });
  await uploadSigned(signed, file, (u, init) => fetch(u, { ...init, signal })).catch(() => {
    throw new Error("The upload failed.");
  });
  return { path: signed.path, name: file.name, size: file.size, mime: file.type };
}
