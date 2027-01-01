import { generateKeyPairSync } from 'node:crypto';
import { Storage } from '@google-cloud/storage';
import type { SignedUploadDTO } from '@wb/types';
import type { Env } from '../../config/env';
import {
  assertBucket,
  assertObjectPath,
  assertPrefixPath,
  contentDisposition,
  normalizeMime,
  type ObjectBytes,
  type ReadOptions,
  type ObjectInfo,
  ObjectTooLargeError,
  SIGNED_UPLOAD_TTL_MS,
  statusOf,
  type StorageBackend,
  type StorageBucket,
  type UploadLimits,
} from './storage-common';

// The Google Cloud Storage backend (spec 2026-10-03 s11). Talks to GCS through `@google-cloud/storage` with
// Application Default Credentials; with no private key the library signs through IAM `signBlob`. Clients only ever get
// signed URLs / POST policies. Errors name the operation and a status code only: the library's own message is never
// echoed. Not the default: see `STORAGE_BACKEND` (`local` is).

/**
 * The client options for `STORAGE_EMULATOR_HOST` (fake-gcs-server), given as the origin (`http://127.0.0.1:56843`) or
 * with the `/storage/v1` suffix. The library reads the variable itself as its JSON API base URL, so it is normalised
 * to carry the suffix (process-wide; emulator mode only), while `apiEndpoint` stays the bare origin, which is where
 * the form-upload URL of a POST policy points. Signing needs a private key, which the emulator never checks: a
 * throw-away RSA key is generated per process. Never used when no emulator host is configured.
 */
export function emulatorStorageOptions(host: string): ConstructorParameters<typeof Storage>[0] {
  const origin = host.replace(/\/+$/, '').replace(/\/storage\/v1$/, '');
  process.env.STORAGE_EMULATOR_HOST = `${origin}/storage/v1`;
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    apiEndpoint: origin,
    projectId: 'wb-emulator',
    credentials: { client_email: 'emulator@wb-emulator.iam.gserviceaccount.com', private_key: privateKey },
  };
}

export class GcsStorage implements StorageBackend {
  private readonly storage: Storage;
  private readonly names: Record<StorageBucket, string>;

  constructor(env: Env) {
    if (env.NODE_ENV === 'production' && env.STORAGE_EMULATOR_HOST !== undefined) {
      throw new Error('storage: the emulator is not available when NODE_ENV=production');
    }
    this.storage = new Storage(env.STORAGE_EMULATOR_HOST ? emulatorStorageOptions(env.STORAGE_EMULATOR_HOST) : {});
    this.names = { 'table-files': env.GCS_BUCKET_TABLE_FILES, 'inflow-imports': env.GCS_BUCKET_INFLOW_IMPORTS };
  }

  /**
   * A V4 signed POST policy for `path`: the client POSTs a multipart form (`fields` first, the file last) to `url`.
   * The policy limits the size (`content-length-range 0..maxBytes`) and pins the `Content-Type` (one exact-match condition, from the field); it expires in 15 min.
   * Its form fields are exactly `Content-Type` plus what the library adds (`key`, `x-goog-date/credential/algorithm`, `policy`,
   * `x-goog-signature`). It is NOT create-only: the live bucket answered a form that also carried `x-goog-if-generation-match` with
   * 400 InvalidPolicyDocument, and that field is not among the POST form fields GCS documents. The key is unique per request instead
   * (`uuidv7` in the object name) and the policy lives 15 minutes. `scripts/ops/gcs-upload-smoke.mjs` checks this against real GCS.
   */
  async signedUploadUrl(bucket: StorageBucket, path: string, limits: UploadLimits): Promise<SignedUploadDTO> {
    const file = this.file(bucket, path);
    if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 0)
      throw new Error('storage signedUploadUrl: maxBytes must be a non-negative integer');
    const mime = typeof limits.mime === 'string' ? normalizeMime(limits.mime) : '';
    if (mime.length === 0) throw new Error('storage signedUploadUrl: mime is required');
    const expires = Date.now() + SIGNED_UPLOAD_TTL_MS;
    try {
      const [policy] = await file.generateSignedPostPolicyV4({
        expires,
        conditions: [['content-length-range', 0, limits.maxBytes]],
        // The library turns every field into an exact-match policy condition (`{ 'Content-Type': mime }`, `{ key }`, the
        // `x-goog-*` ones), so none of them is repeated in `conditions`: a second condition on the same field (the old explicit
        // `['eq', '$Content-Type', mime]`) is a possible cause of InvalidPolicyDocument: GCS wants one condition per field. Every field returned here is posted unchanged, file last.
        fields: { 'Content-Type': mime },
      });
      return { path, url: policy.url, fields: policy.fields, method: 'POST', expiresAt: new Date(expires).toISOString() };
    } catch (e) {
      throw this.failure('signedUploadUrl', e);
    }
  }

  /** The stored object's size, MIME type and generation (changes on every overwrite), or `null` when there is no such object. */
  async objectInfo(bucket: StorageBucket, path: string): Promise<ObjectInfo | null> {
    const file = this.file(bucket, path);
    let meta: { size?: unknown; contentType?: unknown; generation?: unknown };
    try {
      [meta] = await file.getMetadata();
    } catch (e) {
      if (statusOf(e) === 404) return null;
      throw this.failure('objectInfo', e);
    }
    const size = Number(meta.size);
    if (!Number.isFinite(size) || typeof meta.contentType !== 'string') throw new Error('storage objectInfo: malformed response');
    const g = meta.generation;
    return { size, mime: meta.contentType, generation: typeof g === 'string' || typeof g === 'number' ? String(g) : null };
  }

  /**
   * A time-limited download URL for `path`. With `downloadName` the response is an attachment under that name
   * (a signed `response-content-disposition`). Signing does not check the object exists; use `objectInfo` for that.
   */
  async signedDownloadUrl(
    bucket: StorageBucket,
    path: string,
    ttlSeconds: number,
    opts: { downloadName?: string } = {},
  ): Promise<{ url: string; expiresAt: string }> {
    const file = this.file(bucket, path);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1)
      throw new Error('storage signedDownloadUrl: ttlSeconds must be a positive integer');
    const expires = Date.now() + ttlSeconds * 1000;
    try {
      const [url] = await file.getSignedUrl({
        version: 'v4',
        action: 'read',
        expires,
        ...(opts.downloadName === undefined ? {} : { responseDisposition: contentDisposition(opts.downloadName) }),
      });
      return { url, expiresAt: new Date(expires).toISOString() };
    } catch (e) {
      throw this.failure('signedDownloadUrl', e);
    }
  }

  /** The object's bytes (at most `maxBytes`: a longer object aborts the stream) and MIME type; `null` when there is no such object. */
  async readObject(bucket: StorageBucket, path: string, maxBytes: number, opts: ReadOptions = {}): Promise<ObjectBytes | null> {
    const info = await this.objectInfo(bucket, path);
    if (!info) return null;
    if (info.size > maxBytes) throw new ObjectTooLargeError(maxBytes);
    // pinned to the generation `objectInfo` reported, so the bytes always belong to the MIME type and size just read
    const file = this.file(bucket, path, info.generation);
    try {
      const chunks: Buffer[] = [];
      let n = 0;
      const stream = file.createReadStream({ decompress: false });
      const stop = (): void => void stream.destroy(new Error('aborted'));
      opts.signal?.addEventListener('abort', stop, { once: true });
      try {
        opts.signal?.throwIfAborted();
      } catch (e) {
        stop();
        throw e;
      }
      for await (const c of stream as AsyncIterable<Buffer>) {
        n += c.length;
        if (n > maxBytes) {
          stream.destroy();
          throw new ObjectTooLargeError(maxBytes);
        }
        chunks.push(c);
      }
      return { bytes: Buffer.concat(chunks), mime: info.mime };
    } catch (e) {
      if (e instanceof ObjectTooLargeError) throw e;
      if (opts.signal?.aborted) throw opts.signal.reason;
      if (statusOf(e) === 404) return null;
      throw this.failure('readObject', e);
    }
  }

  async copy(bucket: StorageBucket, from: string, to: string): Promise<void> {
    const src = this.file(bucket, from);
    const dest = this.file(bucket, to);
    try {
      // create-only: a destination that exists is a 412
      await src.copy(dest, { preconditionOpts: { ifGenerationMatch: 0 } });
    } catch (e) {
      throw this.failure('copy', e);
    }
  }

  /** Deletes the objects at `paths` (missing objects are ignored). */
  async remove(bucket: StorageBucket, paths: string[]): Promise<void> {
    assertBucket(bucket);
    for (const p of paths) assertObjectPath(p);
    for (let i = 0; i < paths.length; i += 50) {
      try {
        await Promise.all(paths.slice(i, i + 50).map((p) => this.storage.bucket(this.names[bucket]).file(p).delete({ ignoreNotFound: true })));
      } catch (e) {
        throw this.failure('remove', e);
      }
    }
  }

  /**
   * A-internal (not part of the frozen 02-interfaces.md §3 surface): removes every object under `prefix` (a folder
   * path ending in `/`, e.g. `<ws>/<table>/`), for `purgeTable` (`PurgeConsumer`).
   */
  async removePrefix(bucket: StorageBucket, prefix: string): Promise<void> {
    assertBucket(bucket);
    assertPrefixPath(prefix);
    try {
      await this.storage.bucket(this.names[bucket]).deleteFiles({ prefix, force: true });
    } catch (e) {
      throw this.failure('removePrefix', e);
    }
  }

  private file(bucket: StorageBucket, path: string, generation: string | null = null) {
    assertBucket(bucket);
    assertObjectPath(path);
    const b = this.storage.bucket(this.names[bucket]);
    return generation === null ? b.file(path) : b.file(path, { generation });
  }

  private failure(op: string, e: unknown): Error {
    const status = statusOf(e);
    return new Error(`storage ${op} failed${status ? `: ${status}` : ''}${status === 404 ? ' (not found)' : ''}`);
  }
}
