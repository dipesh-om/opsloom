import { createHash } from 'node:crypto';
import { PassThrough, Readable, Writable } from 'node:stream';
import { gcsFileStore } from './file-store';

// The GCS store against a fake bucket object: it proves what the store asks of the client, NOT how real or emulated GCS answers (rehearsal R2).
function fake(opts: { exists?: boolean; failCode?: number; body?: string } = {}) {
  const calls: Array<{ path: string; options: unknown }> = [];
  const written: string[] = [];
  const bucket = {
    file: (path: string) => ({
      createWriteStream: (options: unknown) => {
        calls.push({ path, options });
        const code = opts.exists ? 412 : opts.failCode;
        // a write that is refused answers with the error on the first chunk, as the client does
        if (code !== undefined) return new Writable({ write: (_c, _e, cb) => cb(Object.assign(new Error('refused by the fake'), { code })) });
        const s = new PassThrough();
        s.on('data', (c: Buffer) => written.push(c.toString()));
        return s;
      },
      createReadStream: () => Readable.from([Buffer.from(opts.body ?? 'hello')]),
      getMetadata: async () => [{ size: String((opts.body ?? 'hello').length), contentType: 'text/plain' }],
    }),
    getFiles: async () => [[{ name: 'w/a.txt' }], null],
  };
  return { bucket, calls, written };
}

describe('[tenancy] GCS file store', () => {
  it('writes with the create-only precondition (ifGenerationMatch 0) and the mime type', async () => {
    const f = fake();
    const store = gcsFileStore({ 'table-files': f.bucket as never });
    expect(await store.create('table-files', 'w/a.txt', Readable.from([Buffer.from('hello')]), 'text/plain')).toBe('created');
    expect(f.calls).toHaveLength(1);
    expect(JSON.stringify(f.calls[0]!.options)).toMatch(/"ifGenerationMatch":0/);
    expect(JSON.stringify(f.calls[0]!.options)).toMatch(/text\/plain/);
  });
  it('treats a 412 as "exists: compare the checksum", not as an error', async () => {
    const f = fake({ exists: true });
    const store = gcsFileStore({ 'table-files': f.bucket as never });
    expect(await store.create('table-files', 'w/a.txt', Readable.from([Buffer.from('hello')]), 'text/plain')).toBe('exists');
  });
  it('does not hide another failure as "exists"', async () => {
    const f = fake({ failCode: 500 });
    const store = gcsFileStore({ 'table-files': f.bucket as never });
    await expect(store.create('table-files', 'w/a.txt', Readable.from([Buffer.from('x')]), 'text/plain')).rejects.toThrow();
  });
  it('stat reads the object back and hashes it; a 404 is null, not an error; another failure is an error', async () => {
    const f = fake({ body: 'hello' });
    const store = gcsFileStore({ 'table-files': f.bucket as never });
    expect(await store.stat('table-files', 'w/a.txt')).toEqual({ size: 5, sha256: createHash('sha256').update('hello').digest('hex') });
    const notFound = { file: () => ({ createReadStream: () => new Readable({ read() { this.destroy(Object.assign(new Error('nf'), { code: 404 })); } }) }) };
    expect(await gcsFileStore({ 'table-files': notFound as never }).stat('table-files', 'w/a.txt')).toBeNull();
    const broken = { file: () => ({ createReadStream: () => new Readable({ read() { this.destroy(Object.assign(new Error('/p/x'), { code: 500 })); } }) }) };
    await expect(gcsFileStore({ 'table-files': broken as never }).stat('table-files', 'w/a.txt')).rejects.toThrow(/stat failed \(500\)/);
  });
  it('open gives the stream and the stored type; a 404 is null', async () => {
    const f = fake({ body: 'hello' });
    const o = await gcsFileStore({ 'table-files': f.bucket as never }).open('table-files', 'w/a.txt');
    expect(o!.mime).toBe('text/plain');
    const nf = { file: () => ({ getMetadata: async () => { throw Object.assign(new Error('nf'), { code: 404 }); } }) };
    expect(await gcsFileStore({ 'table-files': nf as never }).open('table-files', 'w/a.txt')).toBeNull();
  });
  it('list asks for the prefix and returns the sorted names', async () => {
    const asked: unknown[] = [];
    const b = { getFiles: async (o: unknown) => { asked.push(o); return [[{ name: 'w/b' }, { name: 'w/a' }]]; } };
    expect(await gcsFileStore({ 'table-files': b as never }).list('table-files', 'w/')).toEqual(['w/a', 'w/b']);
    expect(asked).toEqual([{ prefix: 'w/', autoPaginate: true }]);
  });
  it('refuses a bucket that is not allowed and an unsafe path before it asks the client', async () => {
    const store = gcsFileStore({ 'table-files': fake().bucket as never });
    await expect(store.stat('secrets', 'w/a')).rejects.toThrow();
    await expect(store.stat('table-files', 'w/../a')).rejects.toThrow();
  });
});
