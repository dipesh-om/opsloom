import { isUuid, safeName, type SignedUploadDTO, uuidv7 } from '@wb/types';

// Backend-independent parts of the storage layer: logical buckets, key builders, path validation, MIME and
// Content-Disposition helpers, and the `StorageBackend` interface both backends implement.

export const STORAGE_BUCKETS = ['table-files', 'inflow-imports'] as const;
export type StorageBucket = (typeof STORAGE_BUCKETS)[number];

/** Signed upload POST policies are valid for 15 minutes (spec S10). */
export const SIGNED_UPLOAD_TTL_MS = 15 * 60 * 1000;

/**
 * How many signed upload links one person can ask for in one workspace (the buckets are per workspace, so a person in N workspaces has N allowances): 300 at once, refilled over an hour (5 a minute). One bucket, `route:upload-link:<caller>`,
 * shared by the three issuers (inflow CSV, row file cells, row attachments) so the cap cannot be got around by switching between them; past it the
 * answer is `429 rate_limited` with `Retry-After`. Each link is good for 15 minutes and up to its size limit (#969).
 */
export const UPLOAD_LINK_CAP = { capacity: 300, refillPerMinute: 5, perCaller: true } as const;

export interface UploadLimits {
  /** Policy `content-length-range 0..maxBytes`. */
  maxBytes: number;
  /** The `Content-Type` field, pinned by its one exact-match condition. */
  mime: string;
}

function requireUuid(label: string, v: string): string {
  if (!isUuid(v)) throw new Error(`storage path: ${label} must be a UUID`);
  return v.toLowerCase();
}

/** `safeName`, plus: runs of dots collapse to one (a stored path never contains `..`); empty → `file`. */
function objectName(name: string): string {
  return `${uuidv7()}-${safeName(name).replace(/\.{2,}/g, '.') || 'file'}`;
}

/** `<ws>/<table>/<row>/<uuidv7>-<safeName(name)>` in bucket `table-files`. */
export function tableFilePath(ws: string, tableId: string, rowId: string, name: string): string {
  return `${requireUuid('workspace id', ws)}/${requireUuid('table id', tableId)}/${requireUuid('row id', rowId)}/${objectName(name)}`;
}

/** `<ws>/<sync>/<uuidv7>-<safeName(name)>` in bucket `inflow-imports`. */
export function importFilePath(ws: string, syncId: string, name: string): string {
  return `${requireUuid('workspace id', ws)}/${requireUuid('sync id', syncId)}/${objectName(name)}`;
}

export function assertBucket(bucket: string): asserts bucket is StorageBucket {
  if (!(STORAGE_BUCKETS as readonly string[]).includes(bucket)) throw new Error('storage: bucket not allowed');
}

/** Refuses empty, absolute, traversal (`..`), backslash, control-character and empty-segment paths. */
export function assertObjectPath(path: string): void {
  // eslint-disable-next-line no-control-regex
  const bad = /[\u0000-\u001f\u007f\\]/;
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.length > 1024 ||
    path.startsWith('/') ||
    path.includes('..') ||
    bad.test(path) ||
    path.split('/').some((s) => s === '' || s === '.')
  ) {
    throw new Error('storage: invalid object path');
  }
}

/** Like `assertObjectPath`, for a folder prefix (`removePrefix`): must end with `/` (the one allowed empty segment). */
export function assertPrefixPath(prefix: string): void {
  // eslint-disable-next-line no-control-regex
  const bad = /[\u0000-\u001f\u007f\\]/;
  if (
    typeof prefix !== 'string' ||
    prefix.length === 0 ||
    prefix.length > 1024 ||
    prefix.startsWith('/') ||
    !prefix.endsWith('/') ||
    prefix.includes('..') ||
    bad.test(prefix) ||
    prefix
      .slice(0, -1)
      .split('/')
      .some((s) => s === '' || s === '.')
  ) {
    throw new Error('storage: invalid prefix');
  }
}

/** The `type/subtype` of a Content-Type value: parameters after `;` stripped, trimmed, lower-cased. */
export function normalizeMime(mime: string): string {
  return (mime.split(';')[0] ?? '').trim().toLowerCase();
}

/** `attachment` with an ASCII fallback and the UTF-8 name (RFC 6266); quotes, backslashes and control characters are dropped. */
export function contentDisposition(name: string): string {
  const wellFormed = (name as string & { toWellFormed(): string }).toWellFormed();
  // eslint-disable-next-line no-control-regex
  const ascii = wellFormed.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(wellFormed).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

export function statusOf(e: unknown): number | undefined {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'number' ? c : undefined;
}


export interface ObjectInfo {
  size: number;
  mime: string;
  generation: string | null;
}

/** `signal` stops a read in progress (the read then rejects with the signal's reason). */
export interface ReadOptions {
  signal?: AbortSignal;
}

/** An object read into memory by `readObject`. */
export interface ObjectBytes {
  bytes: Buffer;
  mime: string;
}

/** `readObject` found an object larger than the cap it was given (nothing past the cap is kept). */
export class ObjectTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`storage: the object is larger than ${maxBytes} bytes`);
    this.name = 'ObjectTooLargeError';
  }
}

/** What `StorageService` delegates to: Google Cloud Storage (`GcsStorage`) or the local disk (`LocalDiskStorage`). */
export interface StorageBackend {
  signedUploadUrl(bucket: StorageBucket, path: string, limits: UploadLimits): Promise<SignedUploadDTO>;
  objectInfo(bucket: StorageBucket, path: string): Promise<ObjectInfo | null>;
  signedDownloadUrl(bucket: StorageBucket, path: string, ttlSeconds: number, opts?: { downloadName?: string }): Promise<{ url: string; expiresAt: string }>;
  readObject(bucket: StorageBucket, path: string, maxBytes: number, opts?: ReadOptions): Promise<ObjectBytes | null>;
  /** Server-side copy of `from` to a NEW key `to` in the same bucket: create-only, content type kept, the source untouched. */
  copy(bucket: StorageBucket, from: string, to: string): Promise<void>;
  remove(bucket: StorageBucket, paths: string[]): Promise<void>;
  removePrefix(bucket: StorageBucket, prefix: string): Promise<void>;
}
