import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { uuidv7 } from '@wb/types';
import request from 'supertest';
import { ENV, type Env } from '../../config/env';
import { PlatformErrorFilter } from '../error.filter';
import { inflightUploads, LOCAL_MAX_INFLIGHT_UPLOADS, LocalStorageController, setInflightUploadsForTest } from './local-storage.controller';
import { StorageService, tableFilePath } from './storage.service';

const SECRET = 'controller-secret-controller-secret-012';

async function boot(over: Partial<Env>, root: string): Promise<{ app: INestApplication; svc: StorageService }> {
  const env = { NODE_ENV: 'test', STORAGE_BACKEND: 'local', STORAGE_LOCAL_DIR: root, STORAGE_TOKEN_SECRET: SECRET, STORAGE_PUBLIC_URL: 'http://127.0.0.1:3003', PLATFORM_PUBLIC_URL: 'http://127.0.0.1:3003', ...over } as Env;
  const mod = await Test.createTestingModule({
    controllers: [LocalStorageController],
    providers: [StorageService, { provide: ENV, useValue: env }],
  }).compile();
  const app = mod.createNestApplication({ logger: false });
  app.useGlobalFilters(new PlatformErrorFilter());
  await app.init();
  return { app, svc: mod.get(StorageService) };
}

describe('[security] LocalStorageController', () => {
  let root: string;
  let app: INestApplication;
  let svc: StorageService;
  const path = tableFilePath(uuidv7(), uuidv7(), uuidv7(), 'a.txt');

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'wb-ctl-'));
    ({ app, svc } = await boot({}, root));
  });
  afterEach(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  const tmpFiles = (): string[] => (existsSync(join(root, '.tmp')) ? readdirSync(join(root, '.tmp')) : []);
  const upload = (token: string | undefined, content: string, type = 'text/plain') => {
    const r = request(app.getHttpServer()).post('/v1/storage/local/upload');
    if (token !== undefined) r.field('token', token);
    return r.attach('file', Buffer.from(content), { filename: 'f', contentType: type });
  };

  test('upload then download round trip with hardened headers', async () => {
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 10, mime: 'text/plain' });
    await upload(dto.fields.token, 'hello').expect(204);
    const { url } = await svc.signedDownloadUrl('table-files', path, 60, { downloadName: 'a.txt' });
    const res = await request(app.getHttpServer()).get(`/v1/storage/local/download?t=${new URL(url).searchParams.get('t')}`).expect(200);
    expect(res.text).toBe('hello');
    expect(res.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox', 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' });
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(tmpFiles()).toEqual([]);
  });

  test('size over the token limit is 413 and leaves no temp file or object', async () => {
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 3, mime: 'text/plain' });
    await upload(dto.fields.token, 'hello').expect(413);
    expect(tmpFiles()).toEqual([]);
    await expect(svc.objectInfo('table-files', path)).resolves.toBeNull();
  });

  test('mime mismatch is 415; bad token is 403; second upload is 409', async () => {
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 10, mime: 'text/plain' });
    await upload(dto.fields.token, 'x', 'text/html').expect(415);
    await upload('nonsense', 'x').expect(403);
    await upload(undefined, 'x').expect(403);
    await upload(dto.fields.token, 'x').expect(204);
    await upload(dto.fields.token, 'y').expect(409);
    expect(tmpFiles()).toEqual([]);
  });

  test('a token uploads once: reuse is 409 before any streaming and leaves no temp file; a failed upload frees it', async () => {
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 3, mime: 'text/plain' });
    await upload(dto.fields.token, 'hello').expect(413);
    await upload(dto.fields.token, 'ok').expect(204);
    await upload(dto.fields.token, 'ok').expect(409);
    const other = await svc.signedUploadUrl('table-files', path, { maxBytes: 3, mime: 'text/plain' });
    await upload(other.fields.token, 'ok').expect(409); // object already exists: fail fast
    expect(tmpFiles()).toEqual([]);
  });

  test('beyond the in-flight cap an upload is 503; the counter drains afterwards', async () => {
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 10, mime: 'text/plain' });
    setInflightUploadsForTest(LOCAL_MAX_INFLIGHT_UPLOADS);
    try {
      await upload(dto.fields.token, 'hi').expect(503);
    } finally {
      setInflightUploadsForTest(0);
    }
    await upload(dto.fields.token, 'hi').expect(204);
    expect(inflightUploads()).toBe(0);
  });

  test('download: expired or foreign-purpose token is 403, missing object 404', async () => {
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 10, mime: 'text/plain' });
    await request(app.getHttpServer()).get(`/v1/storage/local/download?t=${dto.fields.token}`).expect(403);
    const { url } = await svc.signedDownloadUrl('table-files', path, 60);
    await request(app.getHttpServer()).get(`/v1/storage/local/download?t=${new URL(url).searchParams.get('t')}`).expect(404);
    jest.useFakeTimers({ now: Date.now() + 120_000, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    try {
      await request(app.getHttpServer()).get(`/v1/storage/local/download?t=${new URL(url).searchParams.get('t')}`).expect(403);
    } finally {
      jest.useRealTimers();
    }
  });

  test('everything is 404 when the backend is not local', async () => {
    const other = await boot({ STORAGE_BACKEND: 'gcs', GCS_BUCKET_TABLE_FILES: 'tb', GCS_BUCKET_INFLOW_IMPORTS: 'ib' }, root);
    try {
      await request(other.app.getHttpServer()).get('/v1/storage/local/download?t=x').expect(404);
      await request(other.app.getHttpServer()).post('/v1/storage/local/upload').field('token', 'x').attach('file', Buffer.from('x'), { filename: 'f', contentType: 'text/plain' }).expect(404);
    } finally {
      await other.app.close();
    }
  });
});
