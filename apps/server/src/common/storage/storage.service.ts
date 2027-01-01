import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { SignedUploadDTO } from '@wb/types';
import { ENV, type Env } from '../../config/env';
import { GcsStorage } from './gcs-storage';
import { LocalDiskStorage } from './local-disk-storage';
import type { ObjectBytes, ObjectInfo, ReadOptions, StorageBackend, StorageBucket, UploadLimits } from './storage-common';

// 02-interfaces.md §3 `StorageService` (A; src/common/storage), decisions A-6/X3, spec 2026-10-03 §11. Bucket-generic;
// used by A (table files), P (attachments) and E (Inflow imports). This is a facade over a pluggable backend chosen by
// `STORAGE_BACKEND`:
//   - `local` (default; live and every dev/test stack): `LocalDiskStorage`, files on disk under `STORAGE_LOCAL_DIR`,
//     "signed URLs" are HMAC tokens served by `LocalStorageController` (`/v1/storage/local/*`).
//   - `gcs`: `GcsStorage`, Google Cloud Storage through `@google-cloud/storage` (V4 signed POST policies / URLs, one unique key per
//     upload (not create-only: a POST policy has no generation precondition), `STORAGE_EMULATOR_HOST` for fake-gcs). Kept for the later GCS move.
// Callers only see this class: the public method surface and the DI token are the same for both backends. Clients
// only ever get signed URLs / POST forms. Errors name the operation and a status code only.

export {
  assertBucket,
  importFilePath,
  normalizeMime,
  SIGNED_UPLOAD_TTL_MS,
  STORAGE_BUCKETS,
  tableFilePath,
  type ObjectBytes,
  type ReadOptions,
  type ObjectInfo,
  ObjectTooLargeError,
  type StorageBackend,
  type StorageBucket,
  type UploadLimits,
} from './storage-common';
export { emulatorStorageOptions, GcsStorage } from './gcs-storage';
export { LocalDiskStorage } from './local-disk-storage';

@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly backend: StorageBackend;
  private readonly env: Env;

  constructor(@Inject(ENV) env: Env) {
    this.env = env;
    this.backend = env.STORAGE_BACKEND === 'gcs' ? new GcsStorage(env) : new LocalDiskStorage(env);
  }

  /** The local-disk backend, or `null` when the backend is GCS (the `/v1/storage/local/*` routes answer 404 then). */
  local(): LocalDiskStorage | null {
    return this.backend instanceof LocalDiskStorage ? this.backend : null;
  }

  onModuleInit(): void {
    // the inflow-imports 7-day expiry is a bucket lifecycle rule on GCS; on disk it is this sweeper (never in tests)
    if (this.env.NODE_ENV !== 'test') this.local()?.startSweeper();
  }

  onModuleDestroy(): void {
    this.local()?.stopSweeper();
  }

  /**
   * An upload form for `path`: the client POSTs a multipart form (`fields` first, the file last) to `url`. The upload is
   * limited in size (`0..maxBytes`), pinned to `mime`, create-only (no overwrite), and valid for 15 min.
   */
  signedUploadUrl(bucket: StorageBucket, path: string, limits: UploadLimits): Promise<SignedUploadDTO> {
    return this.backend.signedUploadUrl(bucket, path, limits);
  }

  /**
   * The object's bytes and MIME type, for server-side use (sending an image to a vendor: bytes, never a URL). `null` when
   * there is no such object; `ObjectTooLargeError` past `maxBytes` (at most that many bytes are held).
   */
  async readObject(bucket: StorageBucket, path: string, maxBytes: number, opts: ReadOptions = {}): Promise<ObjectBytes | null> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('storage readObject: maxBytes must be a non-negative integer');
    opts.signal?.throwIfAborted();
    return this.backend.readObject(bucket, path, maxBytes, opts);
  }

  /** The stored object's size, MIME type and generation (changes on every overwrite), or `null` when there is no such object. */
  objectInfo(bucket: StorageBucket, path: string): Promise<ObjectInfo | null> {
    return this.backend.objectInfo(bucket, path);
  }

  /**
   * A time-limited, absolute download URL for `path`. With `downloadName` the response is an attachment under that name.
   * Signing does not check the object exists; use `objectInfo` for that.
   */
  signedDownloadUrl(
    bucket: StorageBucket,
    path: string,
    ttlSeconds: number,
    opts: { downloadName?: string } = {},
  ): Promise<{ url: string; expiresAt: string }> {
    return this.backend.signedDownloadUrl(bucket, path, ttlSeconds, opts);
  }

  /** A server-side copy of `from` to a new key `to` of the same bucket (create-only, same content type, the source untouched). */
  copy(bucket: StorageBucket, from: string, to: string): Promise<void> {
    return this.backend.copy(bucket, from, to);
  }

  /** Deletes the objects at `paths` (missing objects are ignored). */
  remove(bucket: StorageBucket, paths: string[]): Promise<void> {
    return this.backend.remove(bucket, paths);
  }

  /**
   * A-internal (not part of the frozen 02-interfaces.md §3 surface): removes every object under `prefix` (a folder
   * path ending in `/`, e.g. `<ws>/<table>/`), for `purgeTable` (`PurgeConsumer`).
   */
  removePrefix(bucket: StorageBucket, prefix: string): Promise<void> {
    return this.backend.removePrefix(bucket, prefix);
  }
}
