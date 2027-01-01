// The object stores the files tool copies between: a directory (the local backend's layout) and a GCS bucket. Both give the same four
// operations; `create` never overwrites. Paths are checked with the platform's own rules; nothing here prints a path.
import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream, type Stats } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { assertBucket, assertObjectPath, assertPrefixPath, normalizeMime, statusOf } from '../../common/storage/storage-common';

export interface ObjectStat {
  size: number;
  sha256: string;
}

export interface FileStore {
  /** The paths of the objects under `prefix` (a folder path ending in `/`). */
  list(bucket: string, prefix: string): Promise<string[]>;
  /** The object's size and sha256, computed here by reading all of it; `null` when there is no such object. */
  stat(bucket: string, path: string): Promise<ObjectStat | null>;
  open(bucket: string, path: string): Promise<{ stream: Readable; mime: string } | null>;
  /** Writes the object only when there is none: `exists` when there is one (nothing is changed). */
  create(bucket: string, path: string, stream: Readable, mime: string): Promise<'created' | 'exists'>;
}

const DEFAULT_MIME = 'application/octet-stream';

async function hashOf(stream: Readable): Promise<ObjectStat> {
  const h = createHash('sha256');
  let size = 0;
  for await (const c of stream as AsyncIterable<Buffer>) {
    size += c.length;
    h.update(c);
  }
  return { size, sha256: h.digest('hex') };
}

const errno = (e: unknown): string | undefined => (e as { code?: string } | null)?.code;

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** The same rule as the platform's local storage: no component below `root` may be a symbolic link (checked with lstat on each existing one). */
async function lstatNoLinks(root: string, rel: string): Promise<Stats | null> {
  let cur = root;
  let st: Stats | null = null;
  for (const seg of rel.split(sep)) {
    cur = join(cur, seg);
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

/**
 * A directory laid out as the local storage backend does: `<root>/<bucket>/<path>`, the MIME type in `<root>/.meta/<bucket>/<path>.json`, temp files in
 * `<root>/.tmp`. As the platform's own store does, it refuses a symbolic link anywhere below the root (on read and on write), reads with O_NOFOLLOW,
 * and creates folders 0700 and files 0600 for the user who runs the tool (which must be the user the platform runs as, or it cannot read them).
 */
export function localDirStore(root: string): FileStore {
  const rel = (bucket: string, path: string): { object: string; meta: string } => {
    assertBucket(bucket);
    assertObjectPath(path);
    return { object: join(bucket, path), meta: join('.meta', bucket, `${path}.json`) };
  };
  const regularFile = async (relPath: string): Promise<string | null> => {
    const st = await lstatNoLinks(root, relPath);
    if (!st) return null;
    if (!st.isFile()) throw new Error('storage: not a regular file');
    return join(root, relPath);
  };
  const read = async (file: string): Promise<Readable> => {
    const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    return fh.createReadStream();
  };
  return {
    async list(bucket, prefix) {
      assertBucket(bucket);
      assertPrefixPath(prefix);
      const out: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        const here = await lstatNoLinks(root, join(bucket, dir));
        if (!here) return;
        if (!here.isDirectory()) throw new Error('storage: not a folder');
        for (const e of await readdir(join(root, bucket, dir), { withFileTypes: true })) {
          if (e.isSymbolicLink()) throw new Error('storage: symbolic links are refused');
          if (e.isDirectory()) await walk(`${dir}${e.name}/`);
          else if (e.isFile()) out.push(`${dir}${e.name}`);
        }
      };
      await walk(prefix);
      return out.sort();
    },
    async stat(bucket, path) {
      const file = await regularFile(rel(bucket, path).object);
      return file ? hashOf(await read(file)) : null;
    },
    async open(bucket, path) {
      const r = rel(bucket, path);
      const file = await regularFile(r.object);
      if (!file) return null;
      let mime = DEFAULT_MIME;
      const meta = await regularFile(r.meta);
      if (meta) {
        try {
          const m = JSON.parse(await readFile(meta, 'utf8')) as { mime?: unknown };
          if (typeof m.mime === 'string' && m.mime !== '') mime = m.mime;
        } catch {
          // an unreadable sidecar: the object is still copied, with the default type
        }
      }
      return { stream: await read(file), mime };
    },
    async create(bucket, path, stream, mime) {
      const r = rel(bucket, path);
      // refuse an existing symlinked folder before anything is written (the same checks the platform makes before it publishes)
      await lstatNoLinks(root, r.object);
      await lstatNoLinks(root, r.meta);
      await mkdir(root, { recursive: true, mode: DIR_MODE });
      await lstatNoLinks(root, '.tmp');
      await mkdir(join(root, '.tmp'), { recursive: true, mode: DIR_MODE });
      await lstatNoLinks(root, '.tmp');
      const tmp = join(root, '.tmp', randomUUID());
      const metaTmp = join(root, '.tmp', randomUUID());
      const file = join(root, r.object);
      const meta = join(root, r.meta);
      const body = JSON.stringify({ mime: normalizeMime(mime) });
      try {
        await pipeline(stream, createWriteStream(tmp, { flags: 'wx', mode: FILE_MODE }));
        await writeFile(metaTmp, body, { flag: 'wx', mode: FILE_MODE });
        await mkdir(dirname(meta), { recursive: true, mode: DIR_MODE });
        await mkdir(dirname(file), { recursive: true, mode: DIR_MODE });
        // the sidecar is claimed first, then the object: of two writers exactly one wins, and no reader sees an object without its type
        let claimed = true;
        try {
          await link(metaTmp, meta);
        } catch (e) {
          if (errno(e) !== 'EEXIST') throw e;
          claimed = false;
          // a sidecar that is there: with an object this is an existing object; without one, a copy that was cut off between the two links,
          // which this run finishes when the sidecar is the one it would have written (never overwritten)
          if (await lstatNoLinks(root, r.object)) return 'exists';
          const theirs = await regularFile(r.meta);
          if (!theirs || (await readFile(theirs, 'utf8')) !== body) throw new Error('storage: a different sidecar is there');
        }
        try {
          await link(tmp, file);
        } catch (e) {
          if (claimed) await unlink(meta).catch(() => undefined);
          if (errno(e) === 'EEXIST') return 'exists';
          throw e;
        }
        return 'created';
      } finally {
        await rm(tmp, { force: true });
        await rm(metaTmp, { force: true });
      }
    },
  };
}

/** What the GCS store needs of a bucket object (`Bucket` of `@google-cloud/storage` fits). */
export interface GcsBucketLike {
  file(path: string): {
    createWriteStream(options: Record<string, unknown>): NodeJS.WritableStream;
    createReadStream(): Readable;
    getMetadata(): Promise<[{ contentType?: unknown }, ...unknown[]]>;
  };
  getFiles(options: { prefix: string; autoPaginate?: boolean }): Promise<[Array<{ name: string }>, ...unknown[]]>;
}

/**
 * A GCS bucket per logical bucket name. NOT proved against real or emulated GCS (rehearsal R2 must): the unit test only checks what is asked of the client.
 * `create` passes `ifGenerationMatch: 0` (create-only); a 412 means the object exists. Errors are reduced to a status, never the library's message.
 */
export function gcsFileStore(buckets: Record<string, GcsBucketLike>): FileStore {
  const bucketOf = (bucket: string): GcsBucketLike => {
    assertBucket(bucket);
    const b = buckets[bucket];
    if (!b) throw new Error('storage: bucket not configured');
    return b;
  };
  return {
    async list(bucket, prefix) {
      assertPrefixPath(prefix);
      const [files] = await bucketOf(bucket).getFiles({ prefix, autoPaginate: true });
      return files.map((f) => f.name).sort();
    },
    async stat(bucket, path) {
      assertObjectPath(path);
      try {
        return await hashOf(bucketOf(bucket).file(path).createReadStream());
      } catch (e) {
        if (statusOf(e) === 404) return null;
        throw new Error(`storage stat failed (${statusOf(e) ?? 'error'})`);
      }
    },
    async open(bucket, path) {
      assertObjectPath(path);
      const file = bucketOf(bucket).file(path);
      try {
        const [meta] = await file.getMetadata();
        return { stream: file.createReadStream(), mime: typeof meta.contentType === 'string' ? meta.contentType : DEFAULT_MIME };
      } catch (e) {
        if (statusOf(e) === 404) return null;
        throw new Error(`storage open failed (${statusOf(e) ?? 'error'})`);
      }
    },
    async create(bucket, path, stream, mime) {
      assertObjectPath(path);
      const file = bucketOf(bucket).file(path);
      try {
        await pipeline(stream, file.createWriteStream({ resumable: false, contentType: normalizeMime(mime), preconditionOpts: { ifGenerationMatch: 0 } }));
        return 'created';
      } catch (e) {
        if (statusOf(e) === 412) return 'exists';
        throw new Error(`storage create failed (${statusOf(e) ?? 'error'})`);
      }
    },
  };
}
