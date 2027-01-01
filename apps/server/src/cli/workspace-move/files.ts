// The core of workspace-files: copies the objects of files.json from a source store to a target store under the SAME paths. It only adds (a
// create-only write; it never overwrites or deletes), checks every entry before the first write, and verifies by reading the TARGET back. The
// sha256 is computed here on both sides (files.json carries none). Errors and the report hold counts and list positions, never a path.
import { assertObjectPath, STORAGE_BUCKETS } from '../../common/storage/storage-common';
import { MoveError } from './errors';
import type { FileStore } from './file-store';

export interface FileEntry {
  bucket: string;
  path: string;
  size: number;
}

export interface BucketPair {
  name: string;
  source: FileStore;
  target: FileStore;
}

export interface BucketReport {
  bucket: string;
  listed: number;
  bytes: number;
  /** objects the source holds under the workspace prefix */
  underPrefix: number;
  /** under the prefix but not in the list: reported, never copied */
  unlistedObjects: number;
  /** listed but not on the source (a run with any of these stops) */
  missingObjects: number;
  toAdd: number;
  present: number;
  added: number;
  verified: number;
}

export interface FilesReport {
  executed: boolean;
  buckets: BucketReport[];
  totals: Omit<BucketReport, 'bucket'>;
}

export interface FilesOptions {
  workspaceId: string;
  /** the parsed files.json */
  list: unknown;
  buckets: BucketPair[];
  execute: boolean;
}

/** The entries of files.json, or a refusal naming the 1-based position of the first bad one. */
export function parseList(list: unknown, workspaceId: string, pairs: string[]): FileEntry[] {
  if (!Array.isArray(list)) throw new MoveError('files_list_invalid', 'the list is not a json array');
  const seen = new Set<string>();
  return list.map((raw: unknown, i) => {
    const at = `entry ${i + 1}`;
    const e = raw as Partial<FileEntry> | null;
    if (!e || typeof e !== 'object' || typeof e.bucket !== 'string' || typeof e.path !== 'string' || !Number.isSafeInteger(e.size) || (e.size as number) < 0) {
      throw new MoveError('files_list_invalid', `${at} is not { bucket, path, size }`);
    }
    if (!(STORAGE_BUCKETS as readonly string[]).includes(e.bucket)) throw new MoveError('files_list_invalid', `${at} names a bucket that is not allowed`);
    if (!pairs.includes(e.bucket)) throw new MoveError('files_list_invalid', `${at} names a bucket with no --bucket pair`);
    try {
      assertObjectPath(e.path);
    } catch {
      throw new MoveError('files_list_invalid', `${at} has an unsafe path`);
    }
    if (!e.path.startsWith(`${workspaceId}/`)) throw new MoveError('files_list_invalid', `${at} is outside the workspace prefix`);
    const key = `${e.bucket}\u0000${e.path}`;
    if (seen.has(key)) throw new MoveError('files_list_invalid', `${at} repeats an earlier entry`);
    seen.add(key);
    return { bucket: e.bucket, path: e.path, size: e.size as number };
  });
}

/** A store failure becomes a refusal with a fixed text: the store's own message could carry a path. */
async function guard<T>(what: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch {
    throw new MoveError('files_store_failed', what);
  }
}

const empty = (): Omit<BucketReport, 'bucket'> => ({ listed: 0, bytes: 0, underPrefix: 0, unlistedObjects: 0, missingObjects: 0, toAdd: 0, present: 0, added: 0, verified: 0 });

export async function moveFiles(opts: FilesOptions): Promise<FilesReport> {
  const entries = parseList(opts.list, opts.workspaceId, opts.buckets.map((b) => b.name));
  const prefix = `${opts.workspaceId}/`;
  const reports: BucketReport[] = [];
  const todo: Array<{ pos: number; entry: FileEntry; pair: BucketPair; sha: string; report: BucketReport }> = [];
  const checks: Array<{ pos: number; entry: FileEntry; pair: BucketPair; sha: string; report: BucketReport }> = [];

  // F1 + the checks, all before the first write
  const conflicts: number[] = [];
  const differing: number[] = [];
  for (const pair of opts.buckets) {
    const mine = entries.map((entry, i) => ({ entry, pos: i + 1 })).filter((x) => x.entry.bucket === pair.name);
    if (mine.length === 0) continue; // a bucket with no listed objects is skipped
    const report: BucketReport = { bucket: pair.name, ...empty(), listed: mine.length, bytes: mine.reduce((n, x) => n + x.entry.size, 0) };
    reports.push(report);
    const under = await guard('the source listing failed', () => pair.source.list(pair.name, prefix));
    const listed = new Set(mine.map((x) => x.entry.path));
    report.underPrefix = under.length;
    report.unlistedObjects = under.filter((p) => !listed.has(p)).length;
    for (const { entry, pos } of mine) {
      const src = await guard(`the source refused entry ${pos}`, () => pair.source.stat(pair.name, entry.path));
      if (!src) {
        report.missingObjects++; // reported by count (the spec); every other object is still copied
        continue;
      }
      if (src.size !== entry.size) {
        differing.push(pos);
        continue;
      }
      const there = await guard(`the target refused entry ${pos}`, () => pair.target.stat(pair.name, entry.path));
      const row = { pos, entry, pair, sha: src.sha256, report };
      if (there && (there.sha256 !== src.sha256 || there.size !== src.size)) conflicts.push(pos);
      else if (there) report.present++;
      else {
        report.toAdd++;
        todo.push(row);
      }
      checks.push(row);
    }
  }
  if (differing.length > 0) throw new MoveError('files_verify_failed', `${differing.length} source objects differ in size from the list (first: entry ${differing[0]}); nothing was written`);
  if (conflicts.length > 0) throw new MoveError('files_conflict', `${conflicts.length} objects exist on the target with another checksum (first: entry ${conflicts[0]}); nothing was written`);

  const sum = (f: (r: BucketReport) => number): number => reports.reduce((n, r) => n + f(r), 0);
  const totals = (): FilesReport['totals'] => ({
    listed: sum((r) => r.listed),
    bytes: sum((r) => r.bytes),
    underPrefix: sum((r) => r.underPrefix),
    unlistedObjects: sum((r) => r.unlistedObjects),
    missingObjects: sum((r) => r.missingObjects),
    toAdd: sum((r) => r.toAdd),
    present: sum((r) => r.present),
    added: sum((r) => r.added),
    verified: sum((r) => r.verified),
  });
  if (!opts.execute) return { executed: false, buckets: reports, totals: totals() };

  // F2: create-only copy, same path, with the MIME type; a stop leaves what was written and a re-run finishes the rest
  let done = 0;
  for (const { entry, pair, report } of todo) {
    let src: Awaited<ReturnType<FileStore['open']>> = null;
    try {
      src = await pair.source.open(pair.name, entry.path);
      if (!src) throw new Error('source object vanished');
      const r = await pair.target.create(pair.name, entry.path, src.stream, src.mime);
      if (r === 'created') {
        report.added++;
        done++;
      }
      // 'exists': written by someone else since the check; the read-back below compares it
    } catch {
      throw new MoveError('files_write_failed', `the copy stopped after ${done} of ${todo.length} objects; nothing was deleted or overwritten; run it again to finish`);
    } finally {
      src?.stream.destroy(); // a target that refuses the object before reading it leaves the source open (no effect on a stream read to its end)
    }
  }

  // read the TARGET back: count, bytes and sha256 of every listed object
  const bad: number[] = [];
  for (const { pos, entry, pair, sha, report } of checks) {
    const there = await guard(`the target could not be read back at entry ${pos}`, () => pair.target.stat(pair.name, entry.path));
    if (there && there.sha256 === sha && there.size === entry.size) report.verified++;
    else bad.push(pos);
  }
  if (bad.length > 0) throw new MoveError('files_verify_failed', `${bad.length} objects on the target do not match the source after the copy (first: entry ${bad[0]})`);
  return { executed: true, buckets: reports, totals: totals() };
}
