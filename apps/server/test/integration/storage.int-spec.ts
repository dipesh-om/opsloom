import { uuidv7 } from '@wb/types';
import { importFilePath, StorageService, tableFilePath } from '../../src/common/storage/storage.service';
import { createTestApp, type TestApp } from '../support/app';
import { uploadWithToken } from '../support/storage';

// StorageService on the default local-disk backend, end to end through the app's `/v1/storage/local/*` routes (a real
// loopback listener; see createTestApp). No fake-gcs needed. The GCS backend is in storage_gcs.int-spec.ts.

describe('[security] StorageService on local disk', () => {
  const ws = uuidv7();
  const T = uuidv7();
  const R = uuidv7();
  let t: TestApp;
  let svc: StorageService;

  beforeAll(async () => {
    t = await createTestApp();
    svc = t.app.get(StorageService);
  });

  afterAll(async () => {
    await svc.removePrefix('table-files', `${ws}/`);
    await svc.removePrefix('inflow-imports', `${ws}/`);
    await t.close();
  });

  const form = (fields: Record<string, string>, file?: { content: string; type: string }): FormData => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    if (file) f.append('file', new Blob([file.content], { type: file.type }), 'x');
    return f;
  };

  test('signed upload, objectInfo (size + mime), signed download with the right headers', async () => {
    const path = tableFilePath(ws, T, R, 'a.txt');
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 1024, mime: 'text/plain' });
    expect(dto).toMatchObject({ path, method: 'POST', fields: { token: expect.any(String) } });
    expect(Date.parse(dto.expiresAt)).toBeGreaterThan(Date.now());
    await uploadWithToken(dto, 'hello');
    await expect(svc.objectInfo('table-files', path)).resolves.toEqual({ size: 5, mime: 'text/plain', generation: expect.any(String) });
    const { url } = await svc.signedDownloadUrl('table-files', path, 60, { downloadName: 'Mine.txt' });
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello');
    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe('sandbox');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('content-disposition')).toContain('attachment; filename="Mine.txt"');
  });

  test('download supports a Range request', async () => {
    const path = tableFilePath(ws, T, R, 'range.txt');
    await uploadWithToken(await svc.signedUploadUrl('table-files', path, { maxBytes: 1024, mime: 'text/plain' }), '0123456789');
    const { url } = await svc.signedDownloadUrl('table-files', path, 60);
    const part = await fetch(url, { headers: { range: 'bytes=3-5' } });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('345');
    expect((await fetch(url, { headers: { range: 'bytes=3-' } })).status).toBe(206);
    expect((await fetch(url, { headers: { range: 'bytes=99-' } })).status).toBe(416);
  });

  test('upload is create-only: a second upload to the same key is 409 and the first stays', async () => {
    const path = tableFilePath(ws, T, R, 'once.txt');
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 1024, mime: 'text/plain' });
    await uploadWithToken(dto, 'first');
    await expect(uploadWithToken(dto, 'second!')).rejects.toThrow(/409/);
    await expect(svc.objectInfo('table-files', path)).resolves.toMatchObject({ size: 5 });
  });

  test('enforces maxBytes and the pinned mime; nothing is left behind', async () => {
    const path = tableFilePath(ws, T, R, 'big.txt');
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 4, mime: 'text/plain' });
    const big = await fetch(dto.url, { method: 'POST', body: form(dto.fields, { content: '12345', type: 'text/plain' }) });
    expect(big.status).toBe(413);
    const wrong = await fetch(dto.url, { method: 'POST', body: form(dto.fields, { content: '1', type: 'text/csv' }) });
    expect(wrong.status).toBe(415);
    await expect(svc.objectInfo('table-files', path)).resolves.toBeNull();
    // the same token still works for a valid file (a failed attempt consumed nothing)
    await uploadWithToken(dto, '1234');
    await expect(svc.objectInfo('table-files', path)).resolves.toMatchObject({ size: 4 });
  });

  test('a missing, tampered, or download-purpose token is 403; the key cannot be chosen by the client', async () => {
    const path = tableFilePath(ws, T, R, 'nope.txt');
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 10, mime: 'text/plain' });
    const file = { content: 'x', type: 'text/plain' };
    const post = (fields: Record<string, string>) => fetch(dto.url, { method: 'POST', body: form(fields, file) }).then((r) => r.status);
    expect(await post({})).toBe(403);
    expect(await post({ token: `${dto.fields.token}x` })).toBe(403);
    expect(await post({ ...dto.fields, key: '../../../etc/passwd', bucket: 'table-files', path: 'x' })).toBe(204);
    await expect(svc.objectInfo('table-files', path)).resolves.not.toBeNull(); // landed at the token's path only
    const down = (await svc.signedDownloadUrl('table-files', path, 60)).url;
    expect(await post({ token: new URL(down).searchParams.get('t') as string })).toBe(403);
    expect((await fetch(`${new URL(dto.url).origin}/v1/storage/local/download?t=${dto.fields.token}`)).status).toBe(403);
    expect((await fetch(`${new URL(dto.url).origin}/v1/storage/local/download`)).status).toBe(403);
  });

  test('download of a missing object is 404', async () => {
    const { url } = await svc.signedDownloadUrl('table-files', tableFilePath(ws, T, R, 'missing.txt'), 60);
    expect((await fetch(url)).status).toBe(404);
  });

  test('CORS: the builder origin may read the upload response; other origins get no allow header', async () => {
    const dto = await svc.signedUploadUrl('table-files', tableFilePath(ws, T, R, 'cors.txt'), { maxBytes: 10, mime: 'text/plain' });
    const origin = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
    const ok = await fetch(dto.url, { method: 'POST', headers: { origin }, body: form(dto.fields, { content: 'x', type: 'text/plain' }) });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe(origin);
    const pre = await fetch(dto.url, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } });
    expect(pre.headers.get('access-control-allow-origin')).toBe(origin);
    const evil = await fetch(dto.url, { method: 'OPTIONS', headers: { origin: 'http://evil.example', 'access-control-request-method': 'POST' } });
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('objectInfo of a missing object is null; buckets are separate', async () => {
    await expect(svc.objectInfo('table-files', tableFilePath(ws, T, R, 'missing2.txt'))).resolves.toBeNull();
    const path = importFilePath(ws, uuidv7(), 'rows.csv');
    await uploadWithToken(await svc.signedUploadUrl('inflow-imports', path, { maxBytes: 1024, mime: 'text/csv' }), 'a,b\n1,2\n');
    await expect(svc.objectInfo('inflow-imports', path)).resolves.toMatchObject({ size: 8 });
    await expect(svc.objectInfo('table-files', path)).resolves.toBeNull();
  });

  test('remove ignores missing objects and deletes existing ones', async () => {
    const path = tableFilePath(ws, T, R, 'b.txt');
    await uploadWithToken(await svc.signedUploadUrl('table-files', path, { maxBytes: 1024, mime: 'text/plain' }), 'x');
    await svc.remove('table-files', [path, tableFilePath(ws, T, R, 'never.txt')]);
    await expect(svc.objectInfo('table-files', path)).resolves.toBeNull();
  });

  test('removePrefix removes the whole table folder and nothing outside it', async () => {
    const keep = tableFilePath(ws, uuidv7(), R, 'keep.txt');
    const gone = [tableFilePath(ws, T, R, 'c.txt'), tableFilePath(ws, T, uuidv7(), 'd.txt')];
    for (const p of [keep, ...gone]) await uploadWithToken(await svc.signedUploadUrl('table-files', p, { maxBytes: 1024, mime: 'text/plain' }), 'x');
    await svc.removePrefix('table-files', `${ws}/${T}/`);
    for (const p of gone) await expect(svc.objectInfo('table-files', p)).resolves.toBeNull();
    await expect(svc.objectInfo('table-files', keep)).resolves.not.toBeNull();
  });

  test('assertBucket rejects other buckets', async () => {
    await expect(svc.objectInfo('somebody-elses' as never, `${ws}/x`)).rejects.toThrow(/bucket/i);
  });
});

describe('[security] local routes under the GCS backend', () => {
  test('answer 404', async () => {
    const t = await createTestApp({ env: { STORAGE_BACKEND: 'gcs', STORAGE_EMULATOR_HOST: 'http://127.0.0.1:1' } });
    try {
      await t.http.get('/v1/storage/local/download?t=x').expect(404);
      await t.http.post('/v1/storage/local/upload').field('token', 'x').attach('file', Buffer.from('x'), { filename: 'f', contentType: 'text/plain' }).expect(404);
    } finally {
      await t.close();
    }
  });
});
