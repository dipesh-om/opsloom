import { uuidv7 } from '@wb/types';
import { GcsStorage, importFilePath, tableFilePath } from '../../src/common/storage/storage.service';
import { parseEnv } from '../../src/config/env';
import { ensureBuckets, uploadWithGcsPolicy } from '../support/storage-gcs';

// The GCS backend against fake-gcs-server (spec 11.4). Skipped (each test passes vacuously) unless STORAGE_EMULATOR_HOST
// is set and the emulator answers; start it with `docker compose -p wb-fake-gcs -f dev/stack/fake-gcs.compose.yml up -d`.
// fake-gcs does not enforce POST-policy conditions or signatures, so this proves the wiring (sign, upload by multipart
// POST, info, download, delete) and NOT size/type/expiry enforcement: that runs against a real staging bucket (H3).

let up = false;

describe('[security] GcsStorage backend (emulator)', () => {
  const t = (name: string, fn: () => Promise<void>): void => {
    test(name, async () => {
      if (up) await fn();
    });
  };
  const ws = uuidv7();
  const T = uuidv7();
  const R = uuidv7();
  let svc: GcsStorage;

  beforeAll(async () => {
    const host = process.env.STORAGE_EMULATOR_HOST;
    if (!host) return;
    try {
      await fetch(`${host.replace(/\/+$/, '')}/storage/v1/b?project=wb`, { signal: AbortSignal.timeout(1500) });
      up = true;
    } catch {
      return;
    }
    svc = new GcsStorage(parseEnv(process.env));
    await ensureBuckets();
  });

  afterAll(async () => {
    if (!up) return;
    await svc.removePrefix('table-files', `${ws}/`);
    await svc.removePrefix('inflow-imports', `${ws}/`);
  });

  t('signed POST policy: upload, objectInfo (size + mime), signed download', async () => {
    const path = tableFilePath(ws, T, R, 'a.txt');
    const dto = await svc.signedUploadUrl('table-files', path, { maxBytes: 1024, mime: 'text/plain' });
    expect(dto).toMatchObject({ path, method: 'POST', fields: expect.objectContaining({ key: path, 'Content-Type': 'text/plain' }) });
    await uploadWithGcsPolicy(dto, 'hello');
    await expect(svc.objectInfo('table-files', path)).resolves.toEqual({ size: 5, mime: 'text/plain', generation: expect.any(String) });
    const { url } = await svc.signedDownloadUrl('table-files', path, 60);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello');
  });

  t('objectInfo of a missing object is null; buckets are separate', async () => {
    await expect(svc.objectInfo('table-files', tableFilePath(ws, T, R, 'missing.txt'))).resolves.toBeNull();
    const path = importFilePath(ws, uuidv7(), 'rows.csv');
    await uploadWithGcsPolicy(await svc.signedUploadUrl('inflow-imports', path, { maxBytes: 1024, mime: 'text/csv' }), 'a,b\n1,2\n');
    await expect(svc.objectInfo('inflow-imports', path)).resolves.toMatchObject({ size: 8 });
    await expect(svc.objectInfo('table-files', path)).resolves.toBeNull();
  });

  t('remove and removePrefix', async () => {
    const path = tableFilePath(ws, T, R, 'b.txt');
    await uploadWithGcsPolicy(await svc.signedUploadUrl('table-files', path, { maxBytes: 1024, mime: 'text/plain' }), 'x');
    await svc.remove('table-files', [path, tableFilePath(ws, T, R, 'never.txt')]);
    await expect(svc.objectInfo('table-files', path)).resolves.toBeNull();
    const keep = tableFilePath(ws, uuidv7(), R, 'keep.txt');
    const gone = tableFilePath(ws, T, R, 'c.txt');
    for (const p of [keep, gone]) await uploadWithGcsPolicy(await svc.signedUploadUrl('table-files', p, { maxBytes: 1024, mime: 'text/plain' }), 'x');
    await svc.removePrefix('table-files', `${ws}/${T}/`);
    await expect(svc.objectInfo('table-files', gone)).resolves.toBeNull();
    await expect(svc.objectInfo('table-files', keep)).resolves.not.toBeNull();
  });
});
