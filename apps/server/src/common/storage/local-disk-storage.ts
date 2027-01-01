import { randomBytes, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, open, readdir, readFile, rm, rmdir, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import type { SignedUploadDTO } from '@wb/types';
import { DEV_STORAGE_TOKEN_SECRET, type Env } from '../../config/env';
import { type DownloadClaims, signLocalToken, type UploadClaims, verifyLocalToken } from './local-token';
import {
  assertBucket,
  assertObjectPath,
  assertPrefixPath,
  normalizeMime,
  type ObjectBytes,
  type ReadOptions,
  type ObjectInfo,
  ObjectTooLargeError,
  SIGNED_UPLOAD_TTL_MS,
  type StorageBackend,
  type StorageBucket,
  type UploadLimits,
} from './storage-common';

// The local-disk backend (the default; live and every dev/test stack). Objects live at `<root>/<bucket>/<path>`, the
// MIME type in a sidecar `<root>/.meta/<bucket>/<path>.json`, in-flight uploads in `<root>/.tmp`. Directories are
// 0o700 and files 0o600. Signed "URLs" point at this server's own `/v1/storage/local/*` routes and carry an HMAC token
// (`local-token.ts`); the routes live in `local-storage.controller.ts`.

const LOCAL_UPLOAD_PATH = '/v1/storage/local/upload';
const LOCAL_DOWNLOAD_PATH = '/v1/storage/local/download';
/** Hard cap on any single upload, whatever its token says (the multer limit). */
export const LOCAL_MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
/** `inflow-imports` objects older than this are swept (the GCS backend uses a bucket lifecycle rule instead). */
const INFLOW_IMPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Free space that must remain beyond an upload's `maxBytes`. */
const LOCAL_FREE_SPACE_MARGIN_BYTES = 1024 ** 3;
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const ORPHAN_SIDECAR_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Create-only publish found the object already there. */
export class ObjectExistsError extends Error {
  constructor() {
    super('storage: object already exists');
  }
}

/** The upload token was already used (its `jti` is claimed). */
export class TokenUsedError extends Error {
  constructor() {
    super('storage: upload token already used');
  }
}

/** The disk has less than `maxBytes` + the safety margin free. */
export class InsufficientSpaceError extends Error {
  constructor() {
    super('storage: insufficient free space');
  }
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

function errno(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

function ignoreMissing(e: unknown): void {
  if (errno(e) !== 'ENOENT') throw e;
}

/**
 * Makes "create the parent directories, then link into them" and "remove the empty directories" exclusive within this process. Without it, any number of
 * prunes can strike between a publisher's `mkdir` and its `link` (even inside `mkdir -p`, which fails with ENOENT when a parent it just made is removed),
 * so no fixed number of retries is enough. Other processes on the same root are still covered by the one retry in `publish`.
 */
let dirGate: Promise<unknown> = Promise.resolve();
function withDirGate<T>(fn: () => Promise<T>): Promise<T> {
  const run = dirGate.then(fn, fn);
  dirGate = run.catch(() => undefined);
  return run;
}

/** Removes `dir` and its empty parents up to (not including) `stop`; best effort. */
function pruneEmpty(dir: string, stop: string): Promise<void> {
  return withDirGate(async () => {
    let cur = dir;
    while (cur.startsWith(stop + sep)) {
      try {
        await rmdir(cur);
      } catch {
        return;
      }
      cur = dirname(cur);
    }
  });
}

export class LocalDiskStorage implements StorageBackend {
  readonly root: string;
  private readonly secret: string;
  private readonly publicUrl: string;
  private timer: NodeJS.Timeout | undefined;

  constructor(env: Env) {
    const dir = env.STORAGE_LOCAL_DIR;
    if (typeof dir !== 'string' || dir === '') throw new Error('storage: STORAGE_LOCAL_DIR is required for the local backend');
    if (env.NODE_ENV === 'production' && !isAbsolute(dir)) throw new Error('storage: STORAGE_LOCAL_DIR must be an absolute path in production');
    const secret = env.STORAGE_TOKEN_SECRET;
    if (typeof secret !== 'string' || secret.length < 32) throw new Error('storage: STORAGE_TOKEN_SECRET must be at least 32 characters');
    if (env.NODE_ENV !== 'test' && secret === DEV_STORAGE_TOKEN_SECRET) throw new Error('storage: the development STORAGE_TOKEN_SECRET is refused outside NODE_ENV=test');
    this.root = resolve(dir);
    this.secret = secret;
    this.publicUrl = String(env.STORAGE_PUBLIC_URL ?? env.PLATFORM_PUBLIC_URL).replace(/\/+$/, '');
  }

  /** Starts the hourly inflow-imports sweeper (unref'd). Called by `StorageService` for the local backend outside tests. */
  startSweeper(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.sweepExpired('inflow-imports', INFLOW_IMPORT_TTL_MS).catch(() => undefined);
      this.sweepTemp(24 * 60 * 60 * 1000).catch(() => undefined);
      this.sweepTokens(TOKEN_TTL_MS).catch(() => undefined);
      this.sweepOrphanSidecars(ORPHAN_SIDECAR_MS).catch(() => undefined);
    }, SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  stopSweeper(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // ---- signing -----------------------------------------------------------------------------------------------

  async signedUploadUrl(bucket: StorageBucket, path: string, limits: UploadLimits): Promise<SignedUploadDTO> {
    this.locate(bucket, path);
    if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 0)
      throw new Error('storage signedUploadUrl: maxBytes must be a non-negative integer');
    const mime = typeof limits.mime === 'string' ? normalizeMime(limits.mime) : '';
    if (mime.length === 0) throw new Error('storage signedUploadUrl: mime is required');
    const exp = Date.now() + SIGNED_UPLOAD_TTL_MS;
    const claims: UploadClaims = { v: 1, kind: 'up', bucket, path, maxBytes: limits.maxBytes, mime, jti: randomBytes(16).toString('base64url'), exp };
    return {
      path,
      url: `${this.publicUrl}${LOCAL_UPLOAD_PATH}`,
      fields: { token: signLocalToken(this.secret, claims) },
      method: 'POST',
      expiresAt: new Date(exp).toISOString(),
    };
  }

  async signedDownloadUrl(
    bucket: StorageBucket,
    path: string,
    ttlSeconds: number,
    opts: { downloadName?: string } = {},
  ): Promise<{ url: string; expiresAt: string }> {
    this.locate(bucket, path);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) throw new Error('storage signedDownloadUrl: ttlSeconds must be a positive integer');
    const exp = Date.now() + ttlSeconds * 1000;
    const claims: DownloadClaims = { v: 1, kind: 'down', bucket, path, exp, ...(opts.downloadName === undefined ? {} : { name: opts.downloadName }) };
    return { url: `${this.publicUrl}${LOCAL_DOWNLOAD_PATH}?t=${signLocalToken(this.secret, claims)}`, expiresAt: new Date(exp).toISOString() };
  }

  verifyUpload(token: unknown): UploadClaims | null {
    return verifyLocalToken(this.secret, token, 'up') as UploadClaims | null;
  }

  verifyDownload(token: unknown): DownloadClaims | null {
    return verifyLocalToken(this.secret, token, 'down') as DownloadClaims | null;
  }

  // ---- paths -------------------------------------------------------------------------------------------------

  /** Absolute object and sidecar paths; throws for a bad bucket/path or one that would leave `<root>/<bucket>`. */
  private locate(bucket: string, path: string): { base: string; object: string; metaBase: string; meta: string } {
    assertBucket(bucket);
    assertObjectPath(path);
    const base = resolve(this.root, bucket);
    const object = resolve(base, path);
    const metaBase = resolve(this.root, '.meta', bucket);
    const meta = resolve(metaBase, `${path}.json`);
    if (!object.startsWith(base + sep) || !meta.startsWith(metaBase + sep)) throw new Error('storage: invalid object path');
    return { base, object, metaBase, meta };
  }

  /** lstat of every existing component below `base` down to `target`: a symlink anywhere is refused. Final stat, or null if missing. */
  private async lstatNoLinks(base: string, target: string): Promise<Stats | null> {
    let cur = base;
    let st: Stats | null = null;
    for (const seg of target.slice(base.length + 1).split(sep)) {
      cur = resolve(cur, seg);
      try {
        st = await lstat(cur);
      } catch (e) {
        if (errno(e) === 'ENOENT' || errno(e) === 'ENOTDIR') return null;
        throw e;
      }
      if (st.isSymbolicLink()) throw new Error('storage: symbolic links are refused');
    }
    return st;
  }

  private tmpDir(): string {
    return resolve(this.root, '.tmp');
  }

  /** A fresh, not yet existing temp file path under `<root>/.tmp` (directory created, 0o700). */
  async newTempPath(): Promise<string> {
    await mkdir(this.tmpDir(), { recursive: true, mode: DIR_MODE });
    return resolve(this.tmpDir(), randomUUID());
  }

  // ---- upload preflight ----------------------------------------------------------------------------------------

  private tokensDir(): string {
    return resolve(this.root, '.tokens');
  }

  /** Claims the single-use `jti` (create-only file); `TokenUsedError` when it was already claimed. */
  async claimToken(jti: string): Promise<void> {
    await mkdir(this.tokensDir(), { recursive: true, mode: DIR_MODE });
    try {
      await (await open(resolve(this.tokensDir(), jti), 'wx', FILE_MODE)).close();
    } catch (e) {
      if (errno(e) === 'EEXIST') throw new TokenUsedError();
      throw e;
    }
  }

  /** Gives a claimed `jti` back (an upload that failed before anything was published may be retried with its token). */
  async releaseToken(jti: string): Promise<void> {
    await unlink(resolve(this.tokensDir(), jti)).catch(() => undefined);
  }

  /** Fails fast (before any byte is streamed): the object or its sidecar already exists, or the disk is too full. */
  async assertUploadable(bucket: StorageBucket, path: string, maxBytes: number): Promise<void> {
    const { object, meta } = this.locate(bucket, path);
    for (const p of [object, meta]) {
      if (await lstat(p).then(() => true, () => false)) throw new ObjectExistsError();
    }
    await mkdir(this.root, { recursive: true, mode: DIR_MODE });
    const fs = await statfs(this.root);
    if (fs.bavail * fs.bsize < maxBytes + LOCAL_FREE_SPACE_MARGIN_BYTES) throw new InsufficientSpaceError();
  }

  // ---- objects -----------------------------------------------------------------------------------------------

  async objectInfo(bucket: StorageBucket, path: string): Promise<ObjectInfo | null> {
    const { base, object, metaBase, meta } = this.locate(bucket, path);
    const st = await this.lstatNoLinks(base, object);
    if (!st || !st.isFile()) return null;
    let mime: string;
    try {
      if ((await this.lstatNoLinks(metaBase, meta)) === null) return null;
      const j = JSON.parse(await readFile(meta, 'utf8')) as { mime?: unknown };
      if (typeof j.mime !== 'string') return null;
      mime = j.mime;
    } catch (e) {
      if (errno(e) === 'ENOENT' || e instanceof SyntaxError) return null;
      throw e;
    }
    const big = await stat(object, { bigint: true });
    const gen = `${big.ino}-${big.mtimeNs}`;
    return { size: st.size, mime, generation: gen === '0-0' ? null : gen };
  }

  /**
   * Publishes the temp file `tmp` as `bucket/path` with `mime`, create-only. The sidecar is claimed first with an
   * atomic `link` (EEXIST → `ObjectExistsError`), then the object is linked in; so readers never see an object without
   * its MIME type, and of two racing uploads exactly one wins. `tmp` is left in place (the caller deletes it).
   */
  async publish(bucket: StorageBucket, path: string, tmp: string, mime: string): Promise<void> {
    const { base, object, metaBase, meta } = this.locate(bucket, path);
    if (!resolve(tmp).startsWith(this.tmpDir() + sep)) throw new Error('storage: invalid temp file');
    await this.lstatNoLinks(base, object); // refuses an already existing symlinked parent
    await this.lstatNoLinks(metaBase, meta);
    // the sidecar goes through a temp file so it appears atomically and complete
    const metaTmp = await this.newTempPath();
    await writeFile(metaTmp, JSON.stringify({ mime: normalizeMime(mime) }), { flag: 'wx', mode: FILE_MODE });
    // pruneEmpty of this process cannot run between mkdir and link (dirGate); one ENOENT retry covers a prune by another process on the same root
    const linkInto = async (from: string, to: string): Promise<void> => {
      for (let attempt = 0; ; attempt++) {
        try {
          await withDirGate(async () => {
            await mkdir(dirname(to), { recursive: true, mode: DIR_MODE });
            await link(from, to);
          });
          return;
        } catch (e) {
          if (errno(e) === 'ENOENT' && attempt === 0) continue;
          throw e;
        }
      }
    };
    try {
      try {
        await linkInto(metaTmp, meta);
      } catch (e) {
        if (errno(e) === 'EEXIST') throw new ObjectExistsError();
        throw e;
      }
      try {
        await linkInto(tmp, object);
      } catch (e) {
        await unlink(meta).catch(() => undefined);
        if (errno(e) === 'EEXIST') throw new ObjectExistsError();
        throw e;
      }
    } finally {
      await unlink(metaTmp).catch(() => undefined);
    }
  }

  /** The object's info and absolute file (symlinks refused); `null` when missing or without sidecar. */
  async openRead(bucket: StorageBucket, path: string): Promise<{ info: ObjectInfo; file: string } | null> {
    const info = await this.objectInfo(bucket, path);
    return info ? { info, file: this.locate(bucket, path).object } : null;
  }

  async readObject(bucket: StorageBucket, path: string, maxBytes: number, opts: ReadOptions = {}): Promise<ObjectBytes | null> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('storage readObject: maxBytes must be a non-negative integer');
    const found = await this.openRead(bucket, path);
    if (!found) return null;
    if (found.info.size > maxBytes) throw new ObjectTooLargeError(maxBytes);
    // O_NOFOLLOW: a file swapped for a symlink after the check is refused; O_NONBLOCK: a swapped-in FIFO cannot block the open
    const fh = await open(found.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((e: unknown) => {
      if (errno(e) === 'ENOENT') return null;
      throw e;
    });
    if (!fh) return null;
    try {
      if (!(await fh.stat()).isFile()) throw new Error('storage: not a regular file');
      // sized from the file, plus one byte, so a file that grew after the size check shows up as a longer read
      const buf = Buffer.alloc(Math.min(maxBytes, found.info.size) + 1);
      let n = 0;
      for (;;) {
        opts.signal?.throwIfAborted();
        const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
        if (bytesRead === 0) break;
        n += bytesRead;
        if (n > maxBytes) throw new ObjectTooLargeError(maxBytes);
      }
      // the file grew after it was measured: the bytes are not the object that was checked
      if (n > found.info.size) throw new Error('storage readObject: the object changed while it was read');
      return { bytes: buf.subarray(0, n), mime: found.info.mime };
    } finally {
      await fh.close();
    }
  }

  /** Copies the object to a new key (create-only, same type): the bytes go through a temp file and `publish`, so the copy shares no inode with the source. */
  async copy(bucket: StorageBucket, from: string, to: string): Promise<void> {
    assertBucket(bucket);
    const found = await this.openRead(bucket, from);
    if (!found) throw new Error('storage copy failed: 404 (not found)');
    const tmp = await this.newTempPath();
    try {
      await copyFile(found.file, tmp, constants.COPYFILE_EXCL);
      await chmod(tmp, FILE_MODE);
      await this.publish(bucket, to, tmp, found.info.mime);
    } finally {
      await unlink(tmp).catch(ignoreMissing);
    }
  }

  async remove(bucket: StorageBucket, paths: string[]): Promise<void> {
    assertBucket(bucket);
    for (const p of paths) assertObjectPath(p);
    for (const p of paths) {
      const { base, object, metaBase, meta } = this.locate(bucket, p);
      // the sidecar goes first: an object without one reads as missing
      await unlink(meta).catch(ignoreMissing);
      await unlink(object).catch(ignoreMissing);
      await pruneEmpty(dirname(meta), metaBase);
      await pruneEmpty(dirname(object), base);
    }
  }

  async removePrefix(bucket: StorageBucket, prefix: string): Promise<void> {
    assertBucket(bucket);
    assertPrefixPath(prefix);
    const { base, object: dir, metaBase, meta } = this.locate(bucket, prefix.slice(0, -1));
    for (const [d, stop] of [
      [meta.slice(0, -'.json'.length), metaBase],
      [dir, base],
    ] as const) {
      const st = await lstat(d).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink()) throw new Error('storage: symbolic links are refused');
      await rm(d, { recursive: true, force: true });
      await pruneEmpty(dirname(d), stop);
    }
  }

  /** Deletes objects (and sidecars) of `bucket` whose mtime is older than `olderThanMs`. Returns how many were removed. */
  async sweepExpired(bucket: StorageBucket, olderThanMs: number, now = Date.now()): Promise<number> {
    assertBucket(bucket);
    const base = resolve(this.root, bucket);
    const cutoff = now - olderThanMs;
    let removed = 0;
    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch((e: unknown) => {
        if (errno(e) === 'ENOENT') return [];
        throw e;
      });
      for (const ent of entries) {
        const p = resolve(dir, ent.name);
        if (ent.isDirectory()) {
          await walk(p);
          await pruneEmpty(p, base);
        } else if (ent.isFile()) {
          const st = await lstat(p).catch(() => null);
          if (st && st.mtimeMs < cutoff) {
            await this.remove(bucket, [p.slice(base.length + 1).split(sep).join('/')]);
            removed++;
          }
        }
      }
    };
    await walk(base);
    return removed;
  }

  /** Orphaned temp files (a crash mid-upload) older than `olderThanMs`. */
  async sweepTemp(olderThanMs: number, now = Date.now()): Promise<void> {
    const entries = await readdir(this.tmpDir()).catch(() => [] as string[]);
    for (const n of entries) {
      const p = resolve(this.tmpDir(), n);
      const st = await lstat(p).catch(() => null);
      if (st && st.mtimeMs < now - olderThanMs) await unlink(p).catch(() => undefined);
    }
  }

  /** Single-use token claims older than `olderThanMs` (the tokens themselves have expired long before). */
  async sweepTokens(olderThanMs: number, now = Date.now()): Promise<void> {
    const entries = await readdir(this.tokensDir()).catch(() => [] as string[]);
    for (const n of entries) {
      const p = resolve(this.tokensDir(), n);
      const st = await lstat(p).catch(() => null);
      if (st && st.mtimeMs < now - olderThanMs) await unlink(p).catch(() => undefined);
    }
  }

  /** Sidecars without an object (a crash between the two links) older than `olderThanMs`. */
  async sweepOrphanSidecars(olderThanMs: number, now = Date.now()): Promise<number> {
    let removed = 0;
    for (const bucket of ['table-files', 'inflow-imports'] as const) {
      const metaBase = resolve(this.root, '.meta', bucket);
      const base = resolve(this.root, bucket);
      const walk = async (dir: string): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const ent of entries) {
          const p = resolve(dir, ent.name);
          if (ent.isDirectory()) {
            await walk(p);
            await pruneEmpty(p, metaBase);
          } else if (ent.isFile() && ent.name.endsWith('.json')) {
            const st = await lstat(p).catch(() => null);
            if (!st || st.mtimeMs >= now - olderThanMs) continue;
            const object = resolve(base, p.slice(metaBase.length + 1, -'.json'.length));
            if (await lstat(object).then(() => true, () => false)) continue;
            await unlink(p).catch(() => undefined);
            removed++;
          }
        }
      };
      await walk(metaBase);
    }
    return removed;
  }
}
