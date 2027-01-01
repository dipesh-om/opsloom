import { Storage } from '@google-cloud/storage';
import type { SignedUploadDTO } from '@wb/types';
import { emulatorStorageOptions, type StorageBucket } from '../../src/common/storage/storage.service';
import { parseEnv } from '../../src/config/env';

// Test-only helpers for the GCS backend, against fake-gcs-server (spec 11.4; `dev/stack/fake-gcs.compose.yml`, port 56843):
// `STORAGE_EMULATOR_HOST` comes from apps/server/.env.test(.local). fake-gcs does not enforce POST-policy conditions
// or signatures, so size/type enforcement is NOT tested here (staging, H3).

export function emulatorHost(): string {
  const host = parseEnv(process.env).STORAGE_EMULATOR_HOST;
  if (!host) throw new Error('storage test support needs STORAGE_EMULATOR_HOST (fake-gcs-server, e.g. http://127.0.0.1:56843)');
  return host;
}

let client: Storage | undefined;
/** A GCS client for test fixtures, pointed at the emulator (never at real GCS). */
export function testStorage(): Storage {
  return (client ??= new Storage(emulatorStorageOptions(emulatorHost())));
}

/** The real (env) bucket name behind a logical bucket. */
export function bucketName(logical: StorageBucket): string {
  const env = parseEnv(process.env);
  return logical === 'table-files' ? env.GCS_BUCKET_TABLE_FILES : env.GCS_BUCKET_INFLOW_IMPORTS;
}

/** Creates the logical bucket in the emulator (idempotent). The second argument is kept for old call sites and ignored. */
export async function ensureBucket(logical: StorageBucket, _fileSizeLimit?: number): Promise<void> {
  const bucket = testStorage().bucket(bucketName(logical));
  const [exists] = await bucket.exists();
  if (!exists) await bucket.create();
}

let ensured: Promise<void> | undefined;
/** Both buckets, once per process: specs that only upload need not know which bucket a DTO targets. */
export function ensureBuckets(): Promise<void> {
  return (ensured ??= Promise.all([ensureBucket('table-files'), ensureBucket('inflow-imports')]).then(() => undefined));
}

/** Uploads `content` to a `SignedUploadDTO` (as returned by an `upload-url` route), like a real client: multipart POST, fields first. */
export async function uploadWithGcsPolicy(signed: SignedUploadDTO, content: string | Buffer, _contentType = 'text/plain'): Promise<void> {
  await ensureBuckets();
  const form = new FormData();
  for (const [k, v] of Object.entries(signed.fields)) form.append(k, v);
  form.append('file', new Blob([typeof content === 'string' ? content : new Uint8Array(content)]));
  const res = await fetch(signed.url, { method: signed.method, body: form });
  if (!res.ok) throw new Error(`uploadWithGcsPolicy failed: HTTP ${res.status} ${await res.text().catch(() => '')}`);
}

/** Writes an object directly (a fixture that skips the upload-url route). */
export async function putTestObject(logical: StorageBucket, path: string, content: Buffer | string, contentType: string): Promise<void> {
  await testStorage().bucket(bucketName(logical)).file(path).save(content, { contentType, resumable: false });
}

export async function removeTestObjects(logical: StorageBucket, paths: string[]): Promise<void> {
  await Promise.all(paths.map((p) => testStorage().bucket(bucketName(logical)).file(p).delete({ ignoreNotFound: true })));
}

export async function testObjectExists(logical: StorageBucket, path: string): Promise<boolean> {
  const [exists] = await testStorage().bucket(bucketName(logical)).file(path).exists();
  return exists;
}
