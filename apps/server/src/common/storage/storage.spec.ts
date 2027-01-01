import { Readable } from 'node:stream';
import { safeName, uuidv7 } from '@wb/types';
import type { Env } from '../../config/env';
import { GcsStorage, StorageService, importFilePath, normalizeMime, ObjectTooLargeError, tableFilePath } from './storage.service';

const mockFile = {
  generateSignedPostPolicyV4: jest.fn(),
  getSignedUrl: jest.fn(),
  getMetadata: jest.fn(),
  createReadStream: jest.fn(),
  delete: jest.fn(),
  copy: jest.fn(),
};
const mockBucket = { file: jest.fn(() => mockFile), deleteFiles: jest.fn() };
const mockStorage = { bucket: jest.fn(() => mockBucket) };
const mockStorageCtor = jest.fn(() => mockStorage);
jest.mock('@google-cloud/storage', () => ({ Storage: function (...a: unknown[]) { return (mockStorageCtor as (...x: unknown[]) => unknown)(...a); } }));

const WS = uuidv7();
const T = uuidv7();
const R = uuidv7();
const SYNC = uuidv7();

describe('[rows] storage path helpers', () => {
  test('safeName normalises and caps at 120 chars', () => {
    expect(safeName('Résumé (final).pdf')).toBe('R-sum---final-.pdf');
    expect(safeName('a'.repeat(300)).length).toBe(120);
  });
  test('tableFilePath is <ws>/<table>/<row>/<uuid>-<safe name>', () =>
    expect(tableFilePath(WS, T, R, 'a b.txt')).toMatch(new RegExp(`^${WS}/${T}/${R}/[0-9a-f-]{36}-a-b\\.txt$`)));
  test('importFilePath is <ws>/<sync>/<uuid>-<safe name>', () =>
    expect(importFilePath(WS, SYNC, 'a b.txt')).toMatch(new RegExp(`^${WS}/${SYNC}/[0-9a-f-]{36}-a-b\\.txt$`)));

  test('each call gets a fresh uuid prefix', () => {
    expect(tableFilePath(WS, T, R, 'a.txt')).not.toBe(tableFilePath(WS, T, R, 'a.txt'));
  });

  test.each([
    ['ws', () => tableFilePath('..', T, R, 'a.txt')],
    ['table', () => tableFilePath(WS, 'tbl', R, 'a.txt')],
    ['row', () => tableFilePath(WS, T, `${R}/x`, 'a.txt')],
    ['ws (import)', () => importFilePath('', SYNC, 'a.txt')],
    ['sync', () => importFilePath(WS, '../etc', 'a.txt')],
  ])('builders reject a non-UUID %s id', (_label, build) => {
    expect(build).toThrow(/UUID/);
  });

  test.each(['../../etc/passwd', '..', '/abs/path.txt', 'a..b.txt', '...', '\u0000..\\x', ''])(
    'paths never contain ".." or a leading "/" (%j)',
    (name) => {
      for (const p of [tableFilePath(WS, T, R, name), importFilePath(WS, SYNC, name)]) {
        expect(p).not.toContain('..');
        expect(p.startsWith('/')).toBe(false);
        expect(p.startsWith(`${WS}/`)).toBe(true);
      }
    },
  );
});



const SECRET = 'TOP-SECRET-private-key-material';
const TABLE_BUCKET = 'proj-wb-table-files';
const IMPORT_BUCKET = 'proj-wb-inflow-imports';

function makeEnv(over: Partial<Env> = {}): Env {
  return { GCS_BUCKET_TABLE_FILES: TABLE_BUCKET, GCS_BUCKET_INFLOW_IMPORTS: IMPORT_BUCKET, ...over } as Env;
}

const gcsError = (code: number, message = 'x') => Object.assign(new Error(message), { code });

describe('[rows] GcsStorage backend', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBucket.file.mockReturnValue(mockFile);
    mockStorage.bucket.mockReturnValue(mockBucket);
  });

  const path = tableFilePath(WS, T, R, 'a b.txt');

  describe('client construction', () => {
    test('production: default credentials, no endpoint override', () => {
      new GcsStorage(makeEnv());
      expect(mockStorageCtor).toHaveBeenCalledWith({});
    });
    test.each(['http://127.0.0.1:56843', 'http://127.0.0.1:56843/', 'http://127.0.0.1:56843/storage/v1'])('emulator %s: bare-origin apiEndpoint + isolated throw-away signing credentials', (host) => {
      const saved = process.env.STORAGE_EMULATOR_HOST;
      new GcsStorage(makeEnv({ STORAGE_EMULATOR_HOST: host }));
      expect(process.env.STORAGE_EMULATOR_HOST).toBe('http://127.0.0.1:56843/storage/v1');
      if (saved === undefined) delete process.env.STORAGE_EMULATOR_HOST;
      else process.env.STORAGE_EMULATOR_HOST = saved;
      const opts = mockStorageCtor.mock.calls[0] as unknown as [{ apiEndpoint: string; projectId: string; credentials: { client_email: string; private_key: string } }];
      expect(opts[0].apiEndpoint).toBe('http://127.0.0.1:56843');
      expect(opts[0].credentials.client_email).toMatch(/@/);
      expect(opts[0].credentials.private_key).toContain('BEGIN PRIVATE KEY');
    });
  });

  describe('production never uses the emulator', () => {
    test('refuses an emulator host when NODE_ENV=production', () => {
      expect(() => new GcsStorage(makeEnv({ NODE_ENV: 'production', STORAGE_EMULATOR_HOST: 'http://127.0.0.1:1' }))).toThrow(/emulator/i);
      expect(mockStorageCtor).not.toHaveBeenCalled();
    });
  });

  describe('normalizeMime', () => {
    test.each([
      ['Text/Plain; charset=UTF-8', 'text/plain'],
      ['  IMAGE/PNG  ', 'image/png'],
      ['application/pdf;', 'application/pdf'],
      ['text/csv ; x=y', 'text/csv'],
    ])('%j -> %j', (i, o) => expect(normalizeMime(i)).toBe(o));
  });

  describe('signedUploadUrl', () => {
    test('pins the normalised mime', async () => {
      mockFile.generateSignedPostPolicyV4.mockResolvedValue([{ url: 'u', fields: {} }]);
      await new GcsStorage(makeEnv()).signedUploadUrl('table-files', path, { maxBytes: 1, mime: 'Text/Plain; charset=utf-8' });
      const opts = mockFile.generateSignedPostPolicyV4.mock.calls[0][0] as { conditions: unknown[]; fields: Record<string, string> };
      expect(opts.fields['Content-Type']).toBe('text/plain'); // the library turns the field into the one Content-Type condition
      expect(JSON.stringify(opts.conditions)).not.toContain('Content-Type'); // no second condition on the same field
    });
    test('POST policy: content-length-range 0..maxBytes, Content-Type once (the field), 15 min; maps the bucket env name', async () => {
      mockFile.generateSignedPostPolicyV4.mockResolvedValue([{ url: 'https://storage.googleapis.com/b/', fields: { key: path, policy: 'p', 'x-goog-signature': 's' } }]);
      const before = Date.now();
      const dto = await new GcsStorage(makeEnv()).signedUploadUrl('table-files', path, { maxBytes: 1234, mime: 'text/plain' });
      expect(mockStorage.bucket).toHaveBeenCalledWith(TABLE_BUCKET);
      expect(mockBucket.file).toHaveBeenCalledWith(path);
      const opts = mockFile.generateSignedPostPolicyV4.mock.calls[0][0] as { expires: number; conditions: unknown[]; fields: Record<string, string> };
      expect(opts.conditions).toEqual([['content-length-range', 0, 1234]]);
      expect(opts.fields).toEqual({ 'Content-Type': 'text/plain' });
      expect(opts.expires).toBeGreaterThanOrEqual(before + 15 * 60_000 - 1000);
      expect(opts.expires).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 1000);
      expect(dto).toMatchObject({ path, url: 'https://storage.googleapis.com/b/', method: 'POST' });
      expect(dto.fields).toEqual({ key: path, policy: 'p', 'x-goog-signature': 's' });
      expect(Date.parse(dto.expiresAt)).toBe(opts.expires);
    });
    test('inflow bucket uses its own env name', async () => {
      mockFile.generateSignedPostPolicyV4.mockResolvedValue([{ url: 'u', fields: {} }]);
      await new GcsStorage(makeEnv()).signedUploadUrl('inflow-imports', importFilePath(WS, SYNC, 'a.csv'), { maxBytes: 5, mime: 'text/csv' });
      expect(mockStorage.bucket).toHaveBeenCalledWith(IMPORT_BUCKET);
    });
    test.each([[-1], [1.5], [Number.NaN]])('refuses maxBytes %p', async (maxBytes) => {
      await expect(new GcsStorage(makeEnv()).signedUploadUrl('table-files', path, { maxBytes, mime: 'text/plain' })).rejects.toThrow(/maxBytes/);
    });
    test('refuses an empty mime', async () => {
      await expect(new GcsStorage(makeEnv()).signedUploadUrl('table-files', path, { maxBytes: 1, mime: '' })).rejects.toThrow(/mime/);
    });
  });

  describe('objectInfo', () => {
    test('maps size (string → number) and contentType', async () => {
      mockFile.getMetadata.mockResolvedValue([{ size: '42', contentType: 'image/png' }]);
      await expect(new GcsStorage(makeEnv()).objectInfo('table-files', path)).resolves.toEqual({ size: 42, mime: 'image/png', generation: null });
    });
    test('returns the generation as a string', async () => {
      mockFile.getMetadata.mockResolvedValue([{ size: '1', contentType: 'text/plain', generation: 1712345678901234 }]);
      await expect(new GcsStorage(makeEnv()).objectInfo('table-files', path)).resolves.toMatchObject({ generation: '1712345678901234' });
      mockFile.getMetadata.mockResolvedValue([{ size: '1', contentType: 'text/plain', generation: '17' }]);
      await expect(new GcsStorage(makeEnv()).objectInfo('table-files', path)).resolves.toMatchObject({ generation: '17' });
    });
    test('404 → null', async () => {
      mockFile.getMetadata.mockRejectedValue(gcsError(404));
      await expect(new GcsStorage(makeEnv()).objectInfo('table-files', path)).resolves.toBeNull();
    });
    test('other errors throw without the original message', async () => {
      mockFile.getMetadata.mockRejectedValue(gcsError(500, `boom ${SECRET}`));
      const err = (await new GcsStorage(makeEnv()).objectInfo('table-files', path).catch((e: unknown) => e)) as Error;
      expect(err.message).toBe('storage objectInfo failed: 500');
      expect(err.message).not.toContain(SECRET);
    });
    test('malformed metadata throws', async () => {
      mockFile.getMetadata.mockResolvedValue([{ size: 'abc' }]);
      await expect(new GcsStorage(makeEnv()).objectInfo('table-files', path)).rejects.toThrow(/malformed/);
    });
  });

  describe('readObject', () => {
    const stream = (...chunks: Buffer[]) => Readable.from(chunks);
    test('returns the bytes and MIME, reading the generation objectInfo reported', async () => {
      mockFile.getMetadata.mockResolvedValue([{ size: '3', contentType: 'image/png', generation: '77' }]);
      mockFile.createReadStream.mockReturnValue(stream(Buffer.from([0, 255]), Buffer.from([7])));
      const got = await new GcsStorage(makeEnv()).readObject('table-files', path, 10);
      expect(got?.mime).toBe('image/png');
      expect([...(got?.bytes ?? [])]).toEqual([0, 255, 7]);
      expect(mockBucket.file).toHaveBeenLastCalledWith(path, { generation: '77' });
    });
    test('null for a missing object; refuses an object over the cap before reading', async () => {
      mockFile.getMetadata.mockRejectedValue({ code: 404 });
      await expect(new GcsStorage(makeEnv()).readObject('table-files', path, 10)).resolves.toBeNull();
      mockFile.getMetadata.mockResolvedValue([{ size: '11', contentType: 'image/png' }]);
      mockFile.createReadStream.mockClear();
      await expect(new GcsStorage(makeEnv()).readObject('table-files', path, 10)).rejects.toThrow(ObjectTooLargeError);
      expect(mockFile.createReadStream).not.toHaveBeenCalled();
    });
    test('a stream longer than reported is cut off at the cap', async () => {
      mockFile.getMetadata.mockResolvedValue([{ size: '2', contentType: 'image/png' }]);
      mockFile.createReadStream.mockReturnValue(stream(Buffer.alloc(8), Buffer.alloc(8)));
      await expect(new GcsStorage(makeEnv()).readObject('table-files', path, 10)).rejects.toThrow(ObjectTooLargeError);
    });
    test('a stream failure is a generic storage failure', async () => {
      mockFile.getMetadata.mockResolvedValue([{ size: '2', contentType: 'image/png' }]);
      mockFile.createReadStream.mockReturnValue(Readable.from((async function* () { throw Object.assign(new Error('secret detail'), { code: 503 }); })()));
      const err = (await new GcsStorage(makeEnv()).readObject('table-files', path, 10).catch((e: unknown) => e)) as Error;
      expect(err.message).toBe('storage readObject failed: 503');
    });
  });

  test('StorageService.readObject refuses an invalid cap before any backend call (GCS too)', async () => {
    const svc = new StorageService(makeEnv({ STORAGE_BACKEND: 'gcs' } as never));
    mockFile.getMetadata.mockClear();
    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) await expect(svc.readObject('table-files', path, bad)).rejects.toThrow(/maxBytes/);
    expect(mockFile.getMetadata).not.toHaveBeenCalled();
  });

  describe('signedDownloadUrl', () => {
    test('v4 read URL with the ttl', async () => {
      mockFile.getSignedUrl.mockResolvedValue(['https://signed.example/x']);
      const before = Date.now();
      const out = await new GcsStorage(makeEnv()).signedDownloadUrl('table-files', path, 300);
      const o = mockFile.getSignedUrl.mock.calls[0][0] as { version: string; action: string; expires: number };
      expect(o).toMatchObject({ version: 'v4', action: 'read' });
      expect(o.expires).toBeGreaterThanOrEqual(before + 300_000 - 1000);
      expect(out.url).toBe('https://signed.example/x');
      expect(Date.parse(out.expiresAt)).toBe(o.expires);
    });
    test('downloadName becomes a signed attachment disposition (ASCII fallback + UTF-8 name)', async () => {
      mockFile.getSignedUrl.mockResolvedValue(['u']);
      await new GcsStorage(makeEnv()).signedDownloadUrl('table-files', path, 60, { downloadName: 'Résumé "x".pdf' });
      const o = mockFile.getSignedUrl.mock.calls[0][0] as { responseDisposition: string };
      expect(o.responseDisposition).toBe(`attachment; filename="R_sum_ _x_.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%22x%22.pdf`);
    });
    test('a lone surrogate in the name does not throw', async () => {
      mockFile.getSignedUrl.mockResolvedValue(['https://x']);
      await expect(new GcsStorage(makeEnv()).signedDownloadUrl('table-files', path, 60, { downloadName: 'a\uD800b.pdf' })).resolves.toBeDefined();
      const o = mockFile.getSignedUrl.mock.calls[0][0] as { responseDisposition: string };
      expect(o.responseDisposition).toContain("filename*=UTF-8''a%EF%BF%BDb.pdf");
    });
    test('no downloadName: no disposition is signed', async () => {
      mockFile.getSignedUrl.mockResolvedValue(['u']);
      await new GcsStorage(makeEnv()).signedDownloadUrl('table-files', path, 60);
      expect(mockFile.getSignedUrl.mock.calls[0][0]).not.toHaveProperty('responseDisposition');
    });
    test.each([[0], [-5], [1.5]])('refuses ttl %p', async (ttl) => {
      await expect(new GcsStorage(makeEnv()).signedDownloadUrl('table-files', path, ttl)).rejects.toThrow(/ttl/i);
    });
  });

  describe('remove / removePrefix', () => {
    test('remove deletes each object with ignoreNotFound; empty list does nothing', async () => {
      mockFile.delete.mockResolvedValue([{}]);
      const svc = new GcsStorage(makeEnv());
      const b = tableFilePath(WS, T, R, 'b.txt');
      await svc.remove('table-files', []);
      expect(mockFile.delete).not.toHaveBeenCalled();
      await svc.remove('table-files', [path, b]);
      expect(mockBucket.file.mock.calls.map((c) => (c as unknown[])[0])).toEqual([path, b]);
      expect(mockFile.delete).toHaveBeenCalledTimes(2);
      expect(mockFile.delete).toHaveBeenCalledWith({ ignoreNotFound: true });
    });
    test('remove validates every path before deleting anything', async () => {
      await expect(new GcsStorage(makeEnv()).remove('table-files', [path, '../x'])).rejects.toThrow(/path/i);
      expect(mockFile.delete).not.toHaveBeenCalled();
    });
    test('removePrefix deletes by prefix on the right bucket', async () => {
      mockBucket.deleteFiles.mockResolvedValue([]);
      await new GcsStorage(makeEnv()).removePrefix('table-files', `${WS}/${T}/`);
      expect(mockStorage.bucket).toHaveBeenCalledWith(TABLE_BUCKET);
      expect(mockBucket.deleteFiles).toHaveBeenCalledWith({ prefix: `${WS}/${T}/`, force: true });
    });
    test.each([`${WS}/${T}`, '/x/', '../', '', `${WS}//`, 'a/./'])('removePrefix refuses %j', async (p) => {
      await expect(new GcsStorage(makeEnv()).removePrefix('table-files', p)).rejects.toThrow(/prefix/);
      expect(mockBucket.deleteFiles).not.toHaveBeenCalled();
    });
  });

  describe('copy (CE-M5b)', () => {
    test('copies server side within the bucket, create-only, and validates both paths', async () => {
      mockFile.copy.mockResolvedValue([{}]);
      const svc = new GcsStorage(makeEnv());
      const to = tableFilePath(WS, T, uuidv7(), 'a b.txt');
      await svc.copy('table-files', path, to);
      expect(mockBucket.file.mock.calls.map((c) => (c as unknown[])[0])).toEqual([path, to]);
      expect(mockFile.copy).toHaveBeenCalledWith(expect.anything(), { preconditionOpts: { ifGenerationMatch: 0 } });
      await expect(svc.copy('table-files', path, '../x')).rejects.toThrow(/path/i);
      await expect(svc.copy('avatars' as never, path, to)).rejects.toThrow(/bucket/i);
    });
    test('a missing source and an existing destination surface the operation only', async () => {
      const svc = new GcsStorage(makeEnv());
      const to = tableFilePath(WS, T, uuidv7(), 'a.txt');
      mockFile.copy.mockRejectedValueOnce(gcsError(404, `nope ${SECRET}`));
      const e1 = (await svc.copy('table-files', path, to).catch((e: unknown) => e)) as Error;
      expect(e1.message).toMatch(/^storage copy failed: 404/);
      expect(e1.message).not.toContain(SECRET);
      mockFile.copy.mockRejectedValueOnce(gcsError(412));
      await expect(svc.copy('table-files', path, to)).rejects.toThrow(/^storage copy failed: 412/);
    });
  });

  test('bucket allow-list is enforced before any GCS call', async () => {
    const svc = new GcsStorage(makeEnv());
    const lim = { maxBytes: 1, mime: 'text/plain' };
    await expect(svc.signedUploadUrl('avatars' as never, path, lim)).rejects.toThrow(/bucket/i);
    await expect(svc.objectInfo('../x' as never, path)).rejects.toThrow(/bucket/i);
    await expect(svc.signedDownloadUrl('public' as never, path, 60)).rejects.toThrow(/bucket/i);
    await expect(svc.remove('table-files/..' as never, [path])).rejects.toThrow(/bucket/i);
    await expect(svc.removePrefix('x' as never, `${WS}/`)).rejects.toThrow(/bucket/i);
    expect(mockStorage.bucket).not.toHaveBeenCalled();
  });

  test.each([`${WS}/../x`, `/${WS}/x`, `${WS}//x`, `${WS}/..`, '', `${WS}/x\\..\\y`])('object path %j is refused', async (bad) => {
    const svc = new GcsStorage(makeEnv());
    await expect(svc.objectInfo('table-files', bad)).rejects.toThrow(/path/i);
    await expect(svc.signedDownloadUrl('table-files', bad, 60)).rejects.toThrow(/path/i);
    await expect(svc.signedUploadUrl('table-files', bad, { maxBytes: 1, mime: 'text/plain' })).rejects.toThrow(/path/i);
    expect(mockBucket.file).not.toHaveBeenCalled();
  });

  test('signing failures surface the operation only, never the library message', async () => {
    mockFile.generateSignedPostPolicyV4.mockRejectedValue(new Error(`SigningError: iam denied ${SECRET}`));
    const err = (await new GcsStorage(makeEnv()).signedUploadUrl('table-files', path, { maxBytes: 1, mime: 'text/plain' }).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/^storage signedUploadUrl failed/);
    expect(err.message).not.toContain(SECRET);
  });
});
