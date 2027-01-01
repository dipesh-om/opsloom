#!/usr/bin/env node
// GCS BACKEND ONLY (STORAGE_BACKEND=gcs; the default backend is the local disk and needs no smoke test).
// Real-GCS smoke test for the StorageService signed-URL contract (F1/F2; spec 2026-10-03 s11, S10).
//
// Usage:
//   GCS_SMOKE=1 GCS_BUCKET_TABLE_FILES=<bucket> [GCS_BUCKET_INFLOW_IMPORTS=<bucket>] node scripts/gcs-smoke.mjs
//   (Application Default Credentials; the identity must be able to sign blobs and create/delete objects.)
// Against fake-gcs-server add STORAGE_EMULATOR_HOST=http://127.0.0.1:<port>: signing/enforcement/bucket-config checks
// are then reported SKIP (the emulator checks none of them), the wiring checks still run.
// Refuses to run unless GCS_SMOKE=1. Writes only under `smoke/<uuid>/` and deletes it at the end. Prints PASS/FAIL/SKIP
// per check and exits 1 on any FAIL. Never prints credentials or signed URLs.
//
// The GCS backend's POST form is NOT create-only (a form carrying x-goog-if-generation-match was answered 400 InvalidPolicyDocument),
// so a re-POST to the same key is expected to be ACCEPTED within the policy's lifetime: it is reported as INFO, not a failure. Follow-up
// (security review of the signed upload fix): record `StorageService.objectInfo(...).generation` at attachments register / inflow
// import and verify it on read.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Storage } from '@google-cloud/storage';

/** Pure: do bucket lifecycle rules contain a Delete after `days` days? */
export function hasDeleteAfter(rules, days) {
  return (rules ?? []).some((r) => r?.action?.type === 'Delete' && r?.condition?.age === days);
}
/** Pure: do bucket lifecycle rules abort incomplete multipart uploads after `days` days? */
export function hasAbortMultipartAfter(rules, days) {
  return (rules ?? []).some((r) => r?.action?.type === 'AbortIncompleteMultipartUpload' && r?.condition?.age === days);
}
/** Pure: is a POST/GET rejection status acceptable for "rejected" (any 4xx)? */
export function isRejected(status) {
  return status >= 400 && status < 500;
}

async function post(dto, body, { overrides = {}, drop = [] } = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries({ ...dto.fields, ...overrides })) if (!drop.includes(k)) form.append(k, v);
  form.append('file', new Blob([body]));
  try {
    return (await fetch(dto.url, { method: 'POST', body: form })).status;
  } catch {
    return 0;
  }
}

async function main() {
  if (process.env.GCS_SMOKE !== '1') {
    console.error('gcs-smoke: refusing to run without GCS_SMOKE=1');
    process.exit(2);
  }
  const bucketName = process.env.GCS_BUCKET_TABLE_FILES;
  if (!bucketName) {
    console.error('gcs-smoke: GCS_BUCKET_TABLE_FILES is required');
    process.exit(2);
  }
  const inflowName = process.env.GCS_BUCKET_INFLOW_IMPORTS;
  const emu = process.env.STORAGE_EMULATOR_HOST;
  let opts = {};
  if (emu) {
    const origin = emu.replace(/\/+$/, '').replace(/\/storage\/v1$/, '');
    process.env.STORAGE_EMULATOR_HOST = `${origin}/storage/v1`;
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    opts = { apiEndpoint: origin, projectId: 'wb-emulator', credentials: { client_email: 'emulator@wb-emulator.iam.gserviceaccount.com', private_key: privateKey } };
  }
  const storage = new Storage(opts);
  const bucket = storage.bucket(bucketName);
  const prefix = `smoke/${randomUUID()}/`;
  const key = `${prefix}a.txt`;
  let failed = 0;
  const report = (name, status, note = '') => {
    if (status === 'FAIL') failed++;
    console.log(`${status.padEnd(4)} ${name}${note ? ` - ${note}` : ''}`);
  };
  const check = async (name, fn, { enforcement = false } = {}) => {
    if (emu && enforcement) return report(name, 'SKIP', 'emulator does not enforce');
    try {
      const r = await fn();
      if (r === true || r === undefined) report(name, 'PASS');
      else report(name, 'FAIL', String(r));
    } catch (e) {
      report(name, 'FAIL', `error ${e?.code ?? ''} ${e?.name ?? ''}`.trim());
    }
  };
  const policy = (name, o = {}) =>
    bucket.file(name).generateSignedPostPolicyV4({
      expires: Date.now() + 15 * 60_000,
      conditions: [['content-length-range', 0, 10]],
      fields: { 'Content-Type': 'text/plain' },
      ...o,
    }).then(([p]) => p);

  try {
    let dto;
    await check('signed POST upload ok', async () => {
      dto = await policy(key);
      const st = await post(dto, 'hello');
      return st >= 200 && st < 300 ? true : `status ${st}`;
    });
    await check('re-POST to the same key (INFO: the form is not create-only, an overwrite is expected to be accepted)', async () => {
      const st = await post(dto, 'SWAPPED!');
      console.log(`INFO re-POST to the same key: status ${st}`);
      return true;
    }, { enforcement: true });
    await check('oversize upload rejected', async () => {
      const d = await policy(`${prefix}big.txt`);
      const st = await post(d, 'x'.repeat(11));
      return isRejected(st) ? true : `status ${st}`;
    }, { enforcement: true });
    await check('wrong Content-Type rejected', async () => {
      const d = await policy(`${prefix}ct.txt`);
      const st = await post(d, 'x', { overrides: { 'Content-Type': 'image/png' } });
      return isRejected(st) ? true : `status ${st}`;
    }, { enforcement: true });
    await check('expired policy rejected', async () => {
      const d = await policy(`${prefix}exp.txt`, { expires: Date.now() + 2000 });
      await new Promise((r) => setTimeout(r, 4000));
      const st = await post(d, 'x');
      return isRejected(st) ? true : `status ${st}`;
    }, { enforcement: true });
    await check('path outside the issued key rejected', async () => {
      const d = await policy(`${prefix}own.txt`);
      const st = await post(d, 'x', { overrides: { key: `smoke/${randomUUID()}/other.txt` } });
      return isRejected(st) ? true : `status ${st}`;
    }, { enforcement: true });
    await check('signed download URL works and carries response-content-disposition', async () => {
      const [url] = await bucket.file(key).getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + 60_000, responseDisposition: 'attachment; filename="a.txt"' });
      const res = await fetch(url);
      if (res.status !== 200) return `status ${res.status}`;
      const cd = res.headers.get('content-disposition') ?? '';
      return /attachment/.test(cd) ? true : 'no attachment content-disposition';
    });
    await check('unauthenticated GET without signature is 403', async () => {
      const res = await fetch(`https://storage.googleapis.com/${bucketName}/${key}`);
      return res.status === 403 || res.status === 401 ? true : `status ${res.status}`;
    }, { enforcement: true });
    await check(`bucket ${bucketName}: uniform access + public access prevention enforced`, async () => {
      const [m] = await bucket.getMetadata();
      const ic = m.iamConfiguration ?? {};
      if (ic.uniformBucketLevelAccess?.enabled !== true) return 'uniform bucket-level access is off';
      if (ic.publicAccessPrevention !== 'enforced') return `publicAccessPrevention=${ic.publicAccessPrevention}`;
      return true;
    }, { enforcement: true });
    if (inflowName) {
      await check(`bucket ${inflowName}: lifecycle delete after 7 days, abort incomplete multipart after 1 day`, async () => {
        const [m] = await storage.bucket(inflowName).getMetadata();
        const rules = m.lifecycle?.rule;
        if (!hasDeleteAfter(rules, 7)) return 'no Delete age=7 rule';
        if (!hasAbortMultipartAfter(rules, 1)) return 'no AbortIncompleteMultipartUpload age=1 rule';
        return true;
      }, { enforcement: true });
    } else report('inflow-imports lifecycle', 'SKIP', 'GCS_BUCKET_INFLOW_IMPORTS not set');
  } finally {
    try {
      await bucket.deleteFiles({ prefix, force: true });
    } catch {
      console.log(`WARN cleanup of ${prefix} failed; delete it manually`);
    }
  }
  console.log(failed === 0 ? 'gcs-smoke: OK' : `gcs-smoke: ${failed} check(s) FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
