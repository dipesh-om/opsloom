import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { caseCollisions, locateFile } from '@wb/config-format';
import type { PackageFiles } from '@wb/config-format';
import { CliError, clean } from './output.ts';

/** Top-level folders that hold package files (`wb.yaml` is the one root file). */
const TOP = new Set(['environments', 'workspace', 'tables', 'workflows', 'forms', 'functions', 'rules', 'reports', 'connectors', 'inflows', 'tests']);

export const MAX_FILES = 20_000;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * File kinds the server never (or not yet) exports: a pull neither writes over nor deletes them when the export lacks them. The server
 * exports an empty journal and no access tests, so deleting would destroy what only the developer has.
 */
const LOCAL_ONLY_KINDS = new Set<string>(['environment', 'access-test', 'renames']);

function walk(root: string, rel: string, out: string[]): void {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    // symlinks are neither files nor directories here, so they are never followed or read
    if (e.isDirectory()) {
      if (rel !== '' || TOP.has(e.name)) walk(root, r, out);
    } else if (e.isFile() && (rel !== '' ? e.name !== 'README.md' : e.name === 'wb.yaml')) out.push(r);
  }
}

/** Whether a path relative to the package root is a file `readPackageDir` would read: `wb.yaml`, or a file under a layout folder that is not a README.md. */
export function isPackageFile(path: string): boolean {
  const parts = path.split('/');
  if (parts.length === 1) return path === 'wb.yaml';
  return TOP.has(parts[0]!) && parts[parts.length - 1] !== 'README.md';
}

/** Every package file under `dir` (path with `/` to text), sorted: `wb.yaml` and the files of the layout folders (a README.md is not one). */
export function readPackageDir(dir: string): PackageFiles {
  const paths: string[] = [];
  walk(dir, '', paths);
  paths.sort();
  return new Map(paths.map((p) => [p, readFileSync(join(dir, p), 'utf8')]));
}

const unsafe = (why: string, p: string): never => {
  throw new CliError(1, `refusing a file path from the server (${why}): ${JSON.stringify(clean(p, 80))}`, 'unsafe_path');
};

/** A server-sent path must be a file the layout names, relative and inside the package; never an environment file. */
function checkPath(p: string, local = false): void {
  if (p === '' || p.includes('\0') || p.includes('\\') || /[\u0000-\u001f]/.test(p)) unsafe('not a plain relative path', p);
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) unsafe('absolute', p);
  if (p.split('/').some((s) => s === '' || s === '.' || s === '..')) unsafe('escapes the target directory', p);
  const loc = locateFile(p);
  if (loc === null) unsafe('not a file of the package layout', p);
  if (!local && loc!.kind === 'environment') unsafe('environment files are local', p);
  if (!local && loc!.kind === 'access-test') unsafe('access tests are local', p);
}

/** Checks every server path and the export's size before anything is touched. */
export function validateExport(files: PackageFiles): void {
  if (files.size > MAX_FILES) throw new CliError(1, `the export has ${files.size} files, more than the ${MAX_FILES} the CLI accepts`, 'protocol');
  let total = 0;
  for (const [p, text] of files) {
    checkPath(p);
    const n = Buffer.byteLength(text);
    total += n;
    if (n > MAX_FILE_BYTES) throw new CliError(1, `a file of the export is larger than ${MAX_FILE_BYTES} bytes`, 'protocol');
  }
  if (total > MAX_TOTAL_BYTES) throw new CliError(1, 'the export is larger than the CLI accepts', 'protocol');
  const clash = caseCollisions(files.keys());
  if (clash.length > 0) throw new CliError(1, `the export has paths that differ only in case: ${clash[0]!.map((c) => JSON.stringify(clean(c, 80))).join(', ')}`, 'unsafe_path');
}

/**
 * Walks `rel` below `root` with lstat: no component may be a symlink (a missing tail is fine), every directory component must be a directory,
 * and the final one must be a regular file when it exists. Returns whether the target exists.
 */
function inspect(root: string, rel: string): boolean {
  const parts = rel.split('/');
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return false;
    }
    const last = i === parts.length - 1;
    if (st.isSymbolicLink()) throw new CliError(1, `refusing to write through a symbolic link: ${clean(parts.slice(0, i + 1).join('/'), 120)}`, 'unsafe_path');
    if (last ? !st.isFile() : !st.isDirectory()) throw new CliError(1, `refusing to write: ${clean(parts.slice(0, i + 1).join('/'), 120)} is not ${last ? 'a regular file' : 'a directory'}`, 'unsafe_path');
  }
  return true;
}

const isEmptyDir = (d: string): boolean => {
  try {
    return lstatSync(d).isDirectory() && readdirSync(d).length === 0;
  } catch {
    return false;
  }
};

/**
 * Makes the managed files of `dir` equal `files`. Everything is validated first (paths from the layout allow-list, no symlinks, sizes); then
 * every changed file is staged under a random temp name (`wx`) and renamed into place; byte-identical files are not touched. Managed files
 * that are no longer present are deleted (but a file differing from a server path only in case, and files under `keep`, stay), except `environments/`, `workspace/renames.yaml`, access tests and anything outside the layout.
 * On a failure after writing began, nothing is half-written and the error says how many files were already replaced.
 */
export function writePackageDir(dir: string, files: PackageFiles, keep: string[] = []): { written: number; deleted: number; caseKept: string[][]; keptOmitted: string[] } {
  validateExport(files);
  mkdirSync(dir, { recursive: true });
  const root = resolve(dir);

  const toWrite: [string, string][] = [];
  for (const [p, text] of files) {
    if (inspect(root, p)) {
      try {
        if (readFileSync(join(root, p), 'utf8') === text) continue;
      } catch {
        /* unreadable: rewrite it */
      }
    }
    toWrite.push([p, text]);
  }
  const existing: string[] = [];
  walk(root, '', existing);
  const lowerToServer = new Map([...files.keys()].map((p) => [p.toLowerCase(), p]));
  const caseKept: string[][] = [];
  const keptOmitted: string[] = [];
  const toDelete = existing.filter((p) => {
    if (files.has(p)) return false;
    const loc = locateFile(p);
    if (loc === null || LOCAL_ONLY_KINDS.has(loc.kind)) return false;
    // on a case-insensitive disk the write replaced this very entry: deleting it would delete the server's file
    const twin = lowerToServer.get(p.toLowerCase());
    if (twin !== undefined) {
      caseKept.push([p, twin]);
      return false;
    }
    if (keep.some((k) => p === k || p.startsWith(`${k}/`))) {
      keptOmitted.push(p);
      return false;
    }
    return true;
  });
  for (const p of toDelete) inspect(root, p);

  commitChanges(root, toWrite, toDelete, 'the pull');
  return { written: toWrite.length, deleted: toDelete.length, caseKept, keptOmitted };
}

/** Stages every file under a random temp name (`wx`), renames them into place, then deletes `toDelete` (and the folders that leave empty). */
function commitChanges(root: string, toWrite: [string, string][], toDelete: string[], what: string): void {
  const staged: [string, string, string][] = [];
  try {
    for (const [p, text] of toWrite) {
      const target = join(root, p);
      mkdirSync(dirname(target), { recursive: true });
      const tmp = `${target}.${randomBytes(8).toString('hex')}.wb-tmp`;
      const fd = openSync(tmp, 'wx', 0o644);
      staged.push([p, tmp, target]);
      try {
        writeSync(fd, text);
      } finally {
        closeSync(fd);
      }
    }
  } catch (e) {
    for (const [, tmp] of staged) rmQuiet(tmp);
    throw new CliError(1, `could not stage the files (${errText(e)}); nothing was changed`, 'local_io');
  }
  let done = 0;
  try {
    for (const [, tmp, target] of staged) {
      renameSync(tmp, target);
      done++;
    }
    for (const p of toDelete) {
      unlinkSync(join(root, p));
      for (let d = dirname(join(root, p)); d !== root && isEmptyDir(d); d = dirname(d)) rmdirSync(d);
    }
  } catch (e) {
    for (const [, tmp] of staged.slice(done)) rmQuiet(tmp);
    throw new CliError(1, `${what} stopped part way (${errText(e)}): ${done} of ${staged.length} changed files were replaced; ${what === 'the rename' ? 'restore the package directory from version control (for example git checkout), then run it again' : 'run it again'}`, 'local_io');
  }
}

const rmQuiet = (p: string): void => {
  try {
    unlinkSync(p);
  } catch {
    /* already gone */
  }
};

/** A local failure as `CODE path`, never more. */
export function errText(e: unknown): string {
  const x = e as NodeJS.ErrnoException;
  return clean(`${x?.code ?? 'error'}${x?.path ? ` ${x.path}` : ''}`, 300);
}

/**
 * Applies a local edit to a package directory: `writes` replace or create files, `deletes` remove files. Every path must be one the layout names
 * (environment files and access tests included: this is the developer's own directory), no component may be a symlink, and nothing is touched
 * until every path has been checked.
 */
export function applyPackageChanges(dir: string, writes: PackageFiles, deletes: string[]): { written: number; deleted: number } {
  for (const p of [...writes.keys(), ...deletes]) checkPath(p, true);
  // a path written and a different path deleted that differ only in case are one file on a case-insensitive disk: the delete would remove the write
  const written = new Map([...writes.keys()].map((p) => [p.toLowerCase(), p]));
  if (deletes.some((p) => written.has(p.toLowerCase()) && written.get(p.toLowerCase()) !== p)) {
    throw new CliError(1, 'a rename that only changes the case of a key would move a file onto itself on a case-insensitive disk; rename it to a different name first (nothing was changed)', 'local_io');
  }
  const root = resolve(dir);
  const toWrite: [string, string][] = [];
  for (const [p, text] of writes) {
    if (inspect(root, p)) {
      try {
        if (readFileSync(join(root, p), 'utf8') === text) continue;
      } catch {
        /* unreadable: rewrite it */
      }
    }
    toWrite.push([p, text]);
  }
  const toDelete = deletes.filter((p) => inspect(root, p));
  commitChanges(root, toWrite, toDelete, 'the rename');
  return { written: toWrite.length, deleted: toDelete.length };
}
