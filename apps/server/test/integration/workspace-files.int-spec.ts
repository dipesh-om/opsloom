import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { dirname, join } from 'node:path';
import { runCli } from '../../src/cli/workspace-files.run';
import { MoveError } from '../../src/cli/workspace-move/errors';
import { localDirStore } from '../../src/cli/workspace-move/file-store';
import { moveFiles, type FilesReport } from '../../src/cli/workspace-move/files';

// (WXI-F1..F3) The files tool on two local directories used as the source and the target bucket roots. No database and no network.
const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const TABLE = '33333333-3333-4333-8333-333333333333';
const rowPath = (n: number, name = 'a.txt') => `${WS}/${TABLE}/${'4444444' + n}-4444-4444-8444-444444444444/${name}`;
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

async function put(root: string, bucket: string, path: string, body: string, mime = 'text/plain'): Promise<void> {
  await mkdir(dirname(join(root, bucket, path)), { recursive: true });
  await writeFile(join(root, bucket, path), body);
  await mkdir(dirname(join(root, '.meta', bucket, path)), { recursive: true });
  await writeFile(join(root, '.meta', bucket, `${path}.json`), JSON.stringify({ mime }));
}
async function tree(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(join(d, e.name));
      else out.push(join(d, e.name).slice(root.length + 1) + ':' + sha(await readFile(join(d, e.name))));
    }
  };
  await walk(root).catch(() => undefined);
  return out.sort();
}
const listOf = (entries: Array<{ bucket: string; path: string; size: number }>) => entries;

describe('[tenancy] workspace-files', () => {
  let src: string;
  let dst: string;
  const A = rowPath(1);
  const B = rowPath(2, 'b.bin');
  const C = `${WS}/inflow/c.csv`;
  let list: Array<{ bucket: string; path: string; size: number }>;
  beforeEach(async () => {
    src = await mkdtemp(join(tmpdir(), 'wbf-src-'));
    dst = await mkdtemp(join(tmpdir(), 'wbf-dst-'));
    await put(src, 'table-files', A, 'alpha', 'text/plain');
    await put(src, 'table-files', B, 'bravo-bytes', 'application/octet-stream');
    await put(src, 'inflow-imports', C, 'x,y\n1,2\n', 'text/csv');
    list = listOf([
      { bucket: 'table-files', path: A, size: 5 },
      { bucket: 'table-files', path: B, size: 11 },
      { bucket: 'inflow-imports', path: C, size: 8 },
    ]);
  });
  afterEach(async () => {
    await rm(src, { recursive: true, force: true });
    await rm(dst, { recursive: true, force: true });
  });
  const run = (execute: boolean, over: Partial<Parameters<typeof moveFiles>[0]> = {}): Promise<FilesReport> =>
    moveFiles({
      workspaceId: WS,
      list,
      buckets: ['table-files', 'inflow-imports'].map((name) => ({ name, source: localDirStore(src), target: localDirStore(dst) })),
      execute,
      ...over,
    });

  describe('F1 the list by prefix', () => {
    it('counts the objects under the workspace prefix in each bucket and the ones no list entry names', async () => {
      await put(src, 'table-files', rowPath(3, 'stray.txt'), 'nobody names me');
      await put(src, 'table-files', `${OTHER_WS}/${TABLE}/r/z.txt`, 'another workspace');
      const r = await run(false);
      const tf = r.buckets.find((b) => b.bucket === 'table-files')!;
      expect(tf).toMatchObject({ listed: 2, bytes: 16, underPrefix: 3, unlistedObjects: 1, missingObjects: 0 });
      expect(r.buckets.find((b) => b.bucket === 'inflow-imports')).toMatchObject({ listed: 1, underPrefix: 1, unlistedObjects: 0 });
    });
    it('reports a listed record whose object is missing on the source by count and still copies every other object', async () => {
      list.push({ bucket: 'table-files', path: rowPath(9, 'gone.txt'), size: 3 });
      const dry = await run(false);
      expect(dry.buckets.find((b) => b.bucket === 'table-files')).toMatchObject({ listed: 3, missingObjects: 1, toAdd: 2 });
      const r = await run(true);
      expect(r.totals).toMatchObject({ listed: 4, missingObjects: 1, added: 3, verified: 3 });
      expect((await tree(dst)).length).toBe(6);
    });
    it('skips a bucket with no listed objects', async () => {
      const r = await run(false, { list: list.filter((e) => e.bucket === 'table-files') });
      expect(r.buckets.map((b) => b.bucket)).toEqual(['table-files']);
    });
    it('refuses an entry outside the workspace prefix, an unsafe path and a bucket that is not allowed, by position', async () => {
      for (const bad of [
        { bucket: 'table-files', path: `${OTHER_WS}/${TABLE}/r/z.txt`, size: 1 },
        { bucket: 'table-files', path: `${WS}/../x`, size: 1 },
        { bucket: 'secrets', path: `${WS}/a`, size: 1 },
      ]) {
        const e = await run(true, { list: [list[0]!, bad] }).catch((x: MoveError) => x);
        expect(e).toMatchObject({ code: 'files_list_invalid' });
        expect((e as MoveError).message).toContain('entry 2');
        expect((e as MoveError).message).not.toContain(bad.path);
      }
      expect(await tree(dst)).toEqual([]);
    });
  });

  describe('F2 the copy', () => {
    it('a dry run reads and counts and writes nothing', async () => {
      const r = await run(false);
      expect(r).toMatchObject({ executed: false, totals: { listed: 3, bytes: 24, toAdd: 3, added: 0 } });
      expect(await tree(dst)).toEqual([]);
    });
    it('--execute copies under the same paths with the mime type, and count, bytes and sha256 of the target match', async () => {
      const r = await run(true);
      expect(r).toMatchObject({ executed: true, totals: { listed: 3, bytes: 24, added: 3, present: 0, verified: 3 } });
      expect(await readFile(join(dst, 'table-files', A), 'utf8')).toBe('alpha');
      expect(await readFile(join(dst, 'inflow-imports', C), 'utf8')).toBe('x,y\n1,2\n');
      expect(JSON.parse(await readFile(join(dst, '.meta', 'table-files', `${B}.json`), 'utf8'))).toEqual({ mime: 'application/octet-stream' });
      expect(await tree(dst)).toEqual((await tree(src)));
    });
    it('a re-run adds nothing and still verifies what is on the target', async () => {
      await run(true);
      const before = await tree(dst);
      const r = await run(true);
      expect(r).toMatchObject({ totals: { listed: 3, added: 0, present: 3, verified: 3 } });
      expect(await tree(dst)).toEqual(before);
    });
    it('the target is read back: an object that changed between the write and the check fails the run', async () => {
      const target = localDirStore(dst);
      const real = target.create.bind(target);
      target.create = async (bucket, path, stream, mime) => {
        const r = await real(bucket, path, stream, mime);
        await writeFile(join(dst, bucket, path), 'tampered-after-write');
        return r;
      };
      await expect(run(true, { list: list.filter((x) => x.bucket === 'table-files'), buckets: [{ name: 'table-files', source: localDirStore(src), target }] })).rejects.toMatchObject({ code: 'files_verify_failed' });
    });
    it('an interrupted copy (the write of the 3rd object fails) exits with counts, deletes nothing, and a plain re-run finishes the rest', async () => {
      const target = localDirStore(dst);
      const real = target.create.bind(target);
      let n = 0;
      const opened: Readable[] = [];
      target.create = async (bucket, path, stream, mime) => {
        opened.push(stream);
        if (++n === 3) throw new Error('disk went away');
        return real(bucket, path, stream, mime);
      };
      const buckets = ['table-files', 'inflow-imports'].map((name) => ({ name, source: localDirStore(src), target }));
      const e = await run(true, { buckets }).catch((x: MoveError) => x);
      expect(e).toMatchObject({ code: 'files_write_failed' });
      expect((e as MoveError).message).toMatch(/2 of 3/);
      expect((e as MoveError).message).not.toMatch(/disk went away/);
      expect(opened.map((x) => x.destroyed)).toEqual([true, true, true]); // the refused object's file is closed too: Node 25+ throws when a FileHandle is garbage-collected open
      expect(await tree(dst)).toHaveLength(4); // two objects and their two sidecars; nothing half-written, nothing deleted
      const r = await run(true);
      expect(r.totals).toMatchObject({ present: 2, added: 1, verified: 3 });
      expect(await tree(dst)).toEqual(await tree(src));
    });
    it('a zero-byte object and a name with a space and non-ascii letters keep the same path and sha256', async () => {
      const empty = `${WS}/${TABLE}/55555555-5555-4555-8555-555555555555/empty.txt`;
      const odd = `${WS}/${TABLE}/55555555-5555-4555-8555-555555555555/my report \u00e9\u4e2d.txt`;
      await put(src, 'table-files', empty, '');
      await put(src, 'table-files', odd, 'odd name body');
      list.push({ bucket: 'table-files', path: empty, size: 0 }, { bucket: 'table-files', path: odd, size: 13 });
      const r = await run(true);
      expect(r.totals).toMatchObject({ listed: 5, bytes: 37, added: 5, verified: 5 });
      const e0 = await readFile(join(dst, 'table-files', empty));
      expect(sha(e0)).toBe(sha(''));
      expect(sha(await readFile(join(dst, 'table-files', odd)))).toBe(sha('odd name body'));
      expect(await tree(dst)).toEqual(await tree(src));
    });
    it('a source object that is not in the list is not copied', async () => {
      await put(src, 'table-files', rowPath(3, 'stray.txt'), 'nobody names me');
      await run(true);
      expect((await tree(dst)).join('\n')).not.toContain('stray.txt');
    });
  });

  describe('F3 conflicts', () => {
    it('refuses a path that exists on the target with another checksum, by position, and writes, overwrites and deletes nothing', async () => {
      await put(dst, 'table-files', B, 'different-bytes', 'application/octet-stream');
      await put(dst, 'table-files', `${WS}/${TABLE}/kept/other.txt`, 'unrelated target object');
      const before = await tree(dst);
      const e = await run(true).catch((x: MoveError) => x);
      expect(e).toMatchObject({ code: 'files_conflict' });
      expect((e as MoveError).message).toContain('entry 2');
      expect((e as MoveError).message).not.toContain(B);
      expect(await tree(dst)).toEqual(before);
    });
    it('checks every entry before it writes the first one: a conflict late in the list leaves the earlier objects uncopied', async () => {
      await put(dst, 'inflow-imports', C, 'other csv');
      await expect(run(true)).rejects.toMatchObject({ code: 'files_conflict' });
      expect(await stat(join(dst, 'table-files', A)).catch(() => null)).toBeNull();
    });
    it('an object already on the target with the same checksum is fine', async () => {
      await put(dst, 'table-files', A, 'alpha');
      const r = await run(true);
      expect(r.totals).toMatchObject({ present: 1, added: 2, verified: 3 });
    });
    it('a dry run reports the conflict too and still writes nothing', async () => {
      await put(dst, 'table-files', A, 'changed');
      await expect(run(false)).rejects.toMatchObject({ code: 'files_conflict' });
    });
  });

  describe('the local store stays inside its roots', () => {
    let outside: string;
    beforeEach(async () => {
      outside = await mkdtemp(join(tmpdir(), 'wbf-out-'));
    });
    afterEach(async () => rm(outside, { recursive: true, force: true }));
    const refuse = async (code = 'files_store_failed'): Promise<void> => {
      const e = await run(true).catch((x: MoveError) => x);
      expect(e).toBeInstanceOf(MoveError);
      expect((e as MoveError).code).toBe(code);
      expect((e as MoveError).message).not.toMatch(/wbf-|symbolic|\//);
    };
    it('a symlinked workspace folder on the source is refused: nothing is read from outside the source root', async () => {
      await mkdir(join(outside, TABLE, '44444441-4444-4444-8444-444444444444'), { recursive: true });
      await writeFile(join(outside, TABLE, '44444441-4444-4444-8444-444444444444', 'a.txt'), 'alpha');
      await rm(join(src, 'table-files', WS), { recursive: true });
      await symlink(outside, join(src, 'table-files', WS));
      await refuse();
      expect(await tree(dst)).toEqual([]);
    });
    it('a symlinked workspace folder on the target is refused: nothing is written outside the target root', async () => {
      await mkdir(join(dst, 'table-files'), { recursive: true });
      await symlink(outside, join(dst, 'table-files', WS));
      await refuse();
      expect(await readdir(outside)).toEqual([]);
    });
    it('a symlinked .tmp on the target is refused: no temp file goes through it', async () => {
      await mkdir(dst, { recursive: true });
      await symlink(outside, join(dst, '.tmp'));
      await refuse('files_write_failed');
      expect(await readdir(outside)).toEqual([]);
    });
    it('a symlinked .meta folder on the target is refused', async () => {
      await mkdir(dst, { recursive: true });
      await symlink(outside, join(dst, '.meta'));
      await refuse('files_write_failed');
      expect(await readdir(outside)).toEqual([]);
    });
    it('a symlink as the object itself (target and source) is refused, not followed', async () => {
      await writeFile(join(outside, 'alpha.txt'), 'alpha');
      await mkdir(dirname(join(dst, 'table-files', A)), { recursive: true });
      await symlink(join(outside, 'alpha.txt'), join(dst, 'table-files', A));
      await refuse();
      await rm(join(dst, 'table-files', A));
      await rm(join(src, 'table-files', A));
      await symlink(join(outside, 'alpha.txt'), join(src, 'table-files', A));
      await refuse();
      expect(await tree(dst)).toEqual([]);
    });
  });

  describe('checksums, not sizes', () => {
    it('refuses a conflict of the SAME size and other bytes', async () => {
      await put(dst, 'table-files', A, 'alphx');
      await expect(run(true)).rejects.toMatchObject({ code: 'files_conflict' });
    });
    it('fails the run when the object changed after the write to other bytes of the SAME size', async () => {
      const target = localDirStore(dst);
      const real = target.create.bind(target);
      target.create = async (bucket, path, stream, mime) => {
        const r = await real(bucket, path, stream, mime);
        if (path === A) await writeFile(join(dst, bucket, path), 'alphx');
        return r;
      };
      await expect(run(true, { list: list.filter((x) => x.bucket === 'table-files'), buckets: [{ name: 'table-files', source: localDirStore(src), target }] })).rejects.toMatchObject({ code: 'files_verify_failed' });
    });
    it('create() on an existing path changes neither the object nor its sidecar', async () => {
      await put(dst, 'table-files', A, 'first', 'text/first');
      const r = await localDirStore(dst).create('table-files', A, Readable.from([Buffer.from('second')]), 'text/second');
      expect(r).toBe('exists');
      expect(await readFile(join(dst, 'table-files', A), 'utf8')).toBe('first');
      expect(JSON.parse(await readFile(join(dst, '.meta', 'table-files', `${A}.json`), 'utf8'))).toEqual({ mime: 'text/first' });
    });
  });

  describe('a kill between the two links', () => {
    it('a sidecar without its object is completed by a re-run, not left as a failure', async () => {
      await mkdir(dirname(join(dst, '.meta', 'table-files', A)), { recursive: true });
      await writeFile(join(dst, '.meta', 'table-files', `${A}.json`), JSON.stringify({ mime: 'text/plain' }));
      const r = await run(true);
      expect(r.totals).toMatchObject({ added: 3, verified: 3 });
      expect(await tree(dst)).toEqual(await tree(src));
    });
    it('a sidecar of another type without an object is not overwritten: the run stops with a refusal', async () => {
      await mkdir(dirname(join(dst, '.meta', 'table-files', A)), { recursive: true });
      await writeFile(join(dst, '.meta', 'table-files', `${A}.json`), JSON.stringify({ mime: 'image/png' }));
      await expect(run(true)).rejects.toMatchObject({ code: 'files_write_failed' });
      expect(JSON.parse(await readFile(join(dst, '.meta', 'table-files', `${A}.json`), 'utf8'))).toEqual({ mime: 'image/png' });
    });
  });

  describe('a source object without a sidecar', () => {
    it('is still copied, with the default type, and the count says so', async () => {
      await rm(join(src, '.meta', 'table-files', `${A}.json`));
      const r = await run(true);
      expect(r.totals).toMatchObject({ added: 3, verified: 3 });
      expect(JSON.parse(await readFile(join(dst, '.meta', 'table-files', `${A}.json`), 'utf8'))).toEqual({ mime: 'application/octet-stream' });
    });
  });

  describe('every check has its own test', () => {
    it('a SAME-size conflict late in the list is found before the first write', async () => {
      await put(dst, 'inflow-imports', C, 'x,y\n1,3\n');
      await expect(run(true)).rejects.toMatchObject({ code: 'files_conflict' });
      expect(await stat(join(dst, 'table-files', A)).catch(() => null)).toBeNull();
    });
    it('a source object whose size differs from the list is refused before any write', async () => {
      list[1] = { ...list[1]!, size: 12 };
      await expect(run(true)).rejects.toMatchObject({ code: 'files_verify_failed' });
      expect(await tree(dst)).toEqual([]);
    });
    it('a target object that disappears after the write is not counted as verified', async () => {
      const target = localDirStore(dst);
      const real = target.create.bind(target);
      target.create = async (bucket, path, stream, mime) => {
        const r = await real(bucket, path, stream, mime);
        if (path === A) await rm(join(dst, bucket, path));
        return r;
      };
      await expect(run(true, { list: list.filter((x) => x.bucket === 'table-files'), buckets: [{ name: 'table-files', source: localDirStore(src), target }] })).rejects.toMatchObject({ code: 'files_verify_failed' });
    });
    it('a bucket that is not allowed is refused by position even when a pair exists for it', async () => {
      const e = await run(true, { list: [{ bucket: 'secrets', path: `${WS}/a`, size: 1 }], buckets: [{ name: 'secrets', source: localDirStore(src), target: localDirStore(dst) }] }).catch((x: MoveError) => x);
      expect(e).toMatchObject({ code: 'files_list_invalid' });
      expect((e as MoveError).message).toMatch(/entry 1 .*not allowed/);
    });
    it('an allowed bucket with no --bucket pair is refused by position', async () => {
      const e = await run(true, { buckets: [{ name: 'table-files', source: localDirStore(src), target: localDirStore(dst) }] }).catch((x: MoveError) => x);
      expect(e).toMatchObject({ code: 'files_list_invalid' });
      expect((e as MoveError).message).toMatch(/entry 3 .*no --bucket pair/);
    });
    it('a repeated entry is refused by position', async () => {
      const e = await run(true, { list: [...list, list[0]!] }).catch((x: MoveError) => x);
      expect(e).toMatchObject({ code: 'files_list_invalid' });
      expect((e as MoveError).message).toMatch(/entry 4 repeats/);
      expect(await tree(dst)).toEqual([]);
    });
    it('creates folders 0700 and files 0600 on the target', async () => {
      await run(true);
      expect((await stat(join(dst, 'table-files', WS))).mode & 0o777).toBe(0o700);
      expect((await stat(join(dst, 'table-files', A))).mode & 0o777).toBe(0o600);
      expect((await stat(join(dst, '.meta', 'table-files', `${A}.json`))).mode & 0o777).toBe(0o600);
    });
  });

  describe('output', () => {
    it('holds counts only: no path, workspace id, directory or file name', async () => {
      const r = await runCli(['--workspace', WS, '--list', join(src, 'files.json'), '--bucket', `table-files=${src}:${dst}`, '--bucket', `inflow-imports=${src}:${dst}`, '--execute'], { STORAGE_BACKEND: 'local' }, async () => JSON.stringify(list));
      const text = [...r.out, ...r.err].join('\n');
      expect(r.code).toBe(0);
      expect(text).toMatch(/added 3/);
      expect(text).not.toMatch(new RegExp(`${WS}|${TABLE}|a\\.txt|b\\.bin|c\\.csv|wbf-src|wbf-dst`));
    });
    it('a missing source object is shown prominently in the last line, by count, and the exit code stays 0', async () => {
      list.push({ bucket: 'table-files', path: rowPath(9, 'gone.txt'), size: 3 });
      const r = await runCli(['--workspace', WS, '--list', join(src, 'files.json'), '--bucket', `table-files=${src}:${dst}`, '--bucket', `inflow-imports=${src}:${dst}`, '--execute'], { STORAGE_BACKEND: 'local' }, async () => JSON.stringify(list));
      expect(r.code).toBe(0);
      expect(r.out[r.out.length - 1]).toMatch(/^WARNING: 1 listed objects? (is|are) MISSING on the source/);
      expect(r.out.join('\n')).not.toMatch(/gone\.txt/);
    });
    it('an unexpected failure prints the class only, never the message (it could carry a path)', async () => {
      const r = await runCli(['--workspace', WS, '--list', 'x.json', '--bucket', `table-files=${src}:${dst}`], { STORAGE_BACKEND: 'local' }, async () => JSON.stringify(list.slice(0, 1)), () => { throw new Error('/very/private/path leaked'); });
      expect(r.code).toBe(1);
      expect(r.err).toEqual(['failed: Error']);
    });
    it('an interrupted copy exits 1 with the counts of what was written and what was left', async () => {
      const real = localDirStore(dst);
      let n = 0;
      const stores = () => ({ source: localDirStore(src), target: { ...real, create: async (...a: Parameters<typeof real.create>) => { if (++n === 2) throw new Error('/private/disk path gone'); return real.create(...a); } } });
      const r = await runCli(['--workspace', WS, '--list', 'x.json', '--bucket', `table-files=${src}:${dst}`, '--bucket', `inflow-imports=${src}:${dst}`, '--execute'], { STORAGE_BACKEND: 'local' }, async () => JSON.stringify(list), stores);
      expect(r.code).toBe(1);
      expect(r.err.join('\n')).toMatch(/refused \(files_write_failed\).*1 of 3/);
      expect(r.err.join('\n')).not.toMatch(/private|disk path/);
    });
    it('a refusal prints the code and the position, not the path', async () => {
      await put(dst, 'table-files', A, 'changed');
      const r = await runCli(['--workspace', WS, '--list', join(src, 'files.json'), '--bucket', `table-files=${src}:${dst}`, '--bucket', `inflow-imports=${src}:${dst}`, '--execute'], { STORAGE_BACKEND: 'local' }, async () => JSON.stringify(list));
      expect(r.code).toBe(1);
      expect(r.err.join('\n')).toMatch(/refused \(files_conflict\).*entry 1/);
      expect(r.err.join('\n')).not.toMatch(new RegExp(`${WS}|a\\.txt|wbf-`));
    });
  });
});
