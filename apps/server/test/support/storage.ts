import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SignedUploadDTO } from '@wb/types';
import { LocalDiskStorage } from '../../src/common/storage/local-disk-storage';
import type { StorageBucket } from '../../src/common/storage/storage-common';
import { parseEnv } from '../../src/config/env';

// Test-only storage setup. The default backend is the local disk (STORAGE_BACKEND=local) in a throw-away temp
// directory per test process, so no fake-gcs container is needed. `createTestApp` starts the app on a real loopback
// port and points STORAGE_PUBLIC_URL at it, so `uploadWithToken` and the server-side csv-source fetch both work.
// The GCS backend has its own spec and helpers (`storage-gcs.ts`, gated on fake-gcs).

if (process.env.STORAGE_BACKEND === undefined || process.env.STORAGE_BACKEND === 'local') {
  process.env.STORAGE_BACKEND = 'local';
  if (!process.env.STORAGE_LOCAL_DIR) {
    const dir = mkdtempSync(join(tmpdir(), 'wb-int-storage-'));
    process.env.STORAGE_LOCAL_DIR = dir;
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  }
}

let local: LocalDiskStorage | undefined;
/** The local backend over the test directory (a fixture handle; the app under test has its own instance on the same directory). */
export function testLocalStorage(): LocalDiskStorage {
  return (local ??= new LocalDiskStorage(parseEnv(process.env)));
}

/** Kept for the old call sites: the local backend creates directories on demand. The second argument is ignored. */
export async function ensureBucket(_logical: StorageBucket, _fileSizeLimit?: number): Promise<void> {}

export async function ensureBuckets(): Promise<void> {}

/** The MIME type a signed-upload token pins (decoded, not verified: the server verifies it on upload). */
function pinnedMime(signed: SignedUploadDTO): string | undefined {
  const token = signed.fields.token;
  if (!token) return undefined;
  try {
    return (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { mime?: string }).mime;
  } catch {
    return undefined;
  }
}

/** Uploads `content` to a `SignedUploadDTO` (as returned by an `upload-url` route), like a real client: multipart POST, fields first. */
export async function uploadWithToken(signed: SignedUploadDTO, content: string | Buffer, contentType?: string): Promise<void> {
  const form = new FormData();
  for (const [k, v] of Object.entries(signed.fields)) form.append(k, v);
  const type = contentType ?? pinnedMime(signed) ?? 'text/plain';
  form.append('file', new Blob([typeof content === 'string' ? content : new Uint8Array(content)], { type }), 'upload');
  const res = await fetch(signed.url, { method: signed.method, body: form });
  if (!res.ok) throw new Error(`uploadWithToken failed: HTTP ${res.status} ${await res.text().catch(() => '')}`);
}

/** Writes an object directly (a fixture that skips the upload-url route); replaces an existing one. */
export async function putTestObject(logical: StorageBucket, path: string, content: Buffer | string, contentType: string): Promise<void> {
  const s = testLocalStorage();
  await s.remove(logical, [path]);
  const tmp = await s.newTempPath();
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    await s.publish(logical, path, tmp, contentType);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export async function removeTestObjects(logical: StorageBucket, paths: string[]): Promise<void> {
  await testLocalStorage().remove(logical, paths);
}

export async function testObjectExists(logical: StorageBucket, path: string): Promise<boolean> {
  return (await testLocalStorage().objectInfo(logical, path)) !== null;
}

/** How many objects sit under a folder of a bucket (the folder need not exist): for "nothing was copied" checks. */
export function objectCountUnder(logical: StorageBucket, prefix: string): number {
  const walk = (dir: string): number => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? walk(join(dir, e.name)) : 1), 0) : 0);
  return walk(join(testLocalStorage().root, logical, prefix));
}
