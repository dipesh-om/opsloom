// manifest.json: what an export holds, so the import (and anyone holding the directory) can tell a whole export from a changed or cut one.
// It names files, tables and counts; it holds no row value and no personal value.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { TableHasher } from './checksum';
import { INCLUDED, checksumSkip } from './table-lists';

export const FORMAT_VERSION = 1;
export const MANIFEST_FILE = 'manifest.json';

export interface TableEntry {
  /** Path inside the export directory. */
  file: string;
  rows: number;
  sha256: string;
  /** Rows left out on purpose (`skipRows` of the table), counted on the source. */
  skipped?: number;
}

export interface DataTableEntry {
  id: string;
  /** The physical table name in the `data_<key>` schema. */
  name: string;
  file: string;
  rows: number;
  sha256: string;
}

export interface Manifest {
  formatVersion: number;
  exportedAt: string;
  workspaceId: string;
  /** The workspace's status at the snapshot (the plan expects `suspended`; the export warns otherwise). */
  workspaceStatus: string;
  /** sha256 of the platform schema (every column and trigger of the platform tables): the target must match it. */
  schemaFingerprint: string;
  /** Included tables by `schema.table`; `public.workspaces` is the one row of workspace.json. */
  tables: Record<string, TableEntry>;
  data: { schema: string; tables: DataTableEntry[] };
  /** Derived tables (rebuilt by triggers on the target), compared there. */
  derived: Record<string, { rows: number; sha256: string }>;
  attachments: { count: number; bytes: number };
  /** The server keys the data key is wrapped by. */
  keks: string[];
  /** What the scrub took out of each scrubbed column of a connector table: counts only. */
  scrubbed: { table: string; column: string; removed: number; nulled: number }[];
  /** Workflow runs still running at the snapshot. */
  activeRuns: number;
  people: number;
  /** sha256 of the bytes of every other file of the export, by path. */
  files: Record<string, string>;
}

export const fileSha256 = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });

/** The count and checksum of the rows of one ndjson file (one row per line). */
export async function hashNdjson(file: string, noChecksum: string[] = []): Promise<{ count: number; sha256: string }> {
  const h = new TableHasher(noChecksum);
  for await (const line of createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })) if (line !== '') h.add(line);
  return h.done();
}

/** The files of the directory and the symbolic links among them (a link could point a table file outside the export). */
async function listFiles(dir: string, sub = '', links: string[] = []): Promise<{ files: string[]; links: string[] }> {
  const out: string[] = [];
  for (const e of await readdir(path.join(dir, sub), { withFileTypes: true })) {
    const rel = sub === '' ? e.name : `${sub}/${e.name}`;
    if (e.isSymbolicLink()) links.push(rel);
    else if (e.isDirectory()) out.push(...(await listFiles(dir, rel, links)).files);
    else out.push(rel);
  }
  return { files: out.sort(), links };
}

/**
 * The problems of an export directory against its manifest; empty means whole and unchanged. A problem names a file or a table, never a row.
 * Checks every file's bytes, then re-counts and re-checksums each table file (what the import will compare its loaded rows against).
 */
export async function verifyExport(dir: string): Promise<string[]> {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(dir, MANIFEST_FILE), 'utf8')) as Manifest;
  } catch {
    return [`${MANIFEST_FILE} is missing or is not json`];
  }
  if (manifest.formatVersion !== FORMAT_VERSION) return [`format version ${String(manifest.formatVersion)} is not ${FORMAT_VERSION}`];
  const problems: string[] = [];
  // a path of the manifest never leaves the directory (a changed manifest could name `../x`)
  const inside = (rel: unknown): rel is string => typeof rel === 'string' && rel !== '' && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..');
  if (!manifest.tables || !manifest.files || !manifest.data?.tables) return [`${MANIFEST_FILE} is not a manifest`];
  const named = [...Object.keys(manifest.files), ...Object.values(manifest.tables).map((e) => e.file), ...manifest.data.tables.map((d) => d.file)];
  if (!named.every(inside)) return ['a path in the manifest leaves the export directory'];
  // the manifest covers every included table, the data tables' files and the fixed files
  for (const t of Object.keys(INCLUDED)) if (!manifest.tables[t]) problems.push(`table ${t} is not in the manifest`);
  for (const t of Object.keys(manifest.tables)) if (!INCLUDED[t]) problems.push(`table ${t} is in the manifest but on no list`);
  for (const f of ['workspace.json', 'keys.json', 'files.json', 'people.json']) if (!(f in manifest.files)) problems.push(`file ${f} is not covered by the manifest`);
  for (const e of [...Object.values(manifest.tables), ...manifest.data.tables]) if (!(e.file in manifest.files)) problems.push(`file ${e.file} is not covered by the manifest`);
  const listed = await listFiles(dir);
  for (const link of listed.links) problems.push(`${link} is a symbolic link`);
  const present = new Set(listed.files.filter((f) => f !== MANIFEST_FILE));
  for (const [file, sha] of Object.entries(manifest.files)) {
    if (!present.has(file)) problems.push(`file ${file} is missing`);
    else if ((await fileSha256(path.join(dir, file))) !== sha) problems.push(`file ${file} has changed`);
    present.delete(file);
  }
  for (const file of present) problems.push(`file ${file} is not in the manifest`);
  const tables: [string, TableEntry, string[]][] = [
    ...Object.entries(manifest.tables).map(([t, e]): [string, TableEntry, string[]] => [t, e, checksumSkip(t)]),
    ...manifest.data.tables.map((d): [string, TableEntry, string[]] => [`data ${d.id}`, d, []]),
  ];
  for (const [name, entry, skip] of tables) {
    if (problems.some((p) => p.includes(` ${entry.file} `))) continue; // its bytes already failed
    let got: { count: number; sha256: string };
    try {
      got = await hashNdjson(path.join(dir, entry.file), skip);
    } catch {
      problems.push(`table ${name}: ${entry.file} cannot be read`);
      continue;
    }
    if (got.count !== entry.rows) problems.push(`table ${name}: ${got.count} rows, the manifest says ${entry.rows}`);
    else if (got.sha256 !== entry.sha256) problems.push(`table ${name}: the rows do not match the manifest checksum`);
  }
  return problems;
}
