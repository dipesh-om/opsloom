#!/usr/bin/env node
// GCS BACKEND ONLY. Signs a POST policy for a tiny object through the server's REAL GcsStorage code, uploads it the way the
// clients do (`fields` first, the file last), checks objectInfo, deletes it. Run it on the VM as the wb-server service account (ADC):
//
//   npm run build -w apps/server            # once: this loads apps/server/dist/common/storage/gcs-storage.js
//   GCS_SMOKE=1 GCS_BUCKET_TABLE_FILES=<bucket> node scripts/ops/gcs-upload-smoke.mjs
//
// It writes only under `smoke/<uuid>/` and removes that prefix at the end. It prints only HTTP statuses and the GCS error Code/Details
// of a rejected form; never the URL, the signature, the policy or a credential. Exit 0 when the real code's upload works, 1 otherwise.
//
// After the real-code check it ALSO posts five hand-built shapes with the same library, so one run says which part GCS objects to:
//   old-shape       Content-Type field + eq condition + `x-goog-if-generation-match: 0` field (what the server signed before the fix)
//   field+eq        Content-Type field + explicit eq condition, no generation (two conditions on Content-Type)
//   field-only      Content-Type field, no eq (one condition on Content-Type, the library's: what the server signs now)
//   type-cond-only  the eq condition only, no Content-Type field (the object type then comes from the file part)
//   size-only       only content-length-range
// A run that is killed leaves its `smoke/<uuid>/` objects behind: list `smoke/` in the bucket and delete them (the bucket's
// lifecycle rules, if any, also expire them).
// and re-POSTs the real policy once (INFO: whether an overwrite of the same key is accepted; the server does not rely on it).
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** `Code=... Details=...` of a GCS XML error body (nothing else of the body), or `(no error body)`. */
export function gcsError(body) {
  const pick = (tag) => new RegExp(`<${tag}>([^<]{0,400})</${tag}>`).exec(body)?.[1]?.trim();
  const code = pick('Code');
  const details = pick('Details');
  return [code && `Code=${code}`, details && `Details=${details}`].filter(Boolean).join(' ') || '(no error body)';
}

/** POSTs `dto` as a client does: every field first, the file last. Returns `{status, error}`; a network failure is status 0. */
export async function postForm(dto, body, mime, overrides = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries({ ...dto.fields, ...overrides })) form.append(k, v);
  form.append('file', new Blob([body], { type: mime }), 'smoke.txt');
  try {
    const res = await fetch(dto.url, { method: 'POST', body: form, redirect: 'error' });
    return { status: res.status, error: res.ok ? '' : gcsError(await res.text().catch(() => '')) };
  } catch (e) {
    return { status: 0, error: `network error ${e?.cause?.code ?? e?.name ?? ''}`.trim() };
  }
}

async function main() {
  if (process.env.GCS_SMOKE !== '1') {
    console.error('refusing: set GCS_SMOKE=1 (this writes and deletes objects under smoke/ in a real bucket)');
    process.exit(2);
  }
  if (process.env.STORAGE_EMULATOR_HOST) {
    console.error('refusing: STORAGE_EMULATOR_HOST is set (this checks real GCS, an emulator proves nothing; the library would also read the variable)');
    process.exit(2);
  }
  const bucketName = process.env.GCS_BUCKET_TABLE_FILES;
  if (!bucketName) {
    console.error('GCS_BUCKET_TABLE_FILES is required');
    process.exit(2);
  }
  const dist = path.join(ROOT, 'apps/server/dist/common/storage/gcs-storage.js');
  let GcsStorage;
  try {
    ({ GcsStorage } = createRequire(import.meta.url)(pathToFileURL(dist).pathname));
  } catch {
    console.error('apps/server/dist is not built: run `npm run build -w apps/server` first');
    process.exit(2);
  }
  const { Storage } = createRequire(pathToFileURL(dist).pathname)('@google-cloud/storage');
  const env = { NODE_ENV: 'production', GCS_BUCKET_TABLE_FILES: bucketName, GCS_BUCKET_INFLOW_IMPORTS: process.env.GCS_BUCKET_INFLOW_IMPORTS ?? bucketName };
  const svc = new GcsStorage(env);
  const bucket = new Storage().bucket(bucketName);
  const id = randomUUID();
  const prefix = `smoke/${id}/`;
  const MIME = 'text/plain';
  const BODY = 'gcs upload smoke\n';
  let failed = 0;
  const report = (label, r, extra = '') => console.log(`${r.status >= 200 && r.status < 300 ? 'PASS' : 'FAIL'} ${label}: HTTP ${r.status}${r.error ? ` ${r.error}` : ''}${extra}`);
  const lib = (name, opts) => bucket.file(name).generateSignedPostPolicyV4({ expires: Date.now() + 5 * 60_000, ...opts }).then(([p]) => p);

  try {
    // 1. the real code
    const real = `${prefix}real.txt`;
    const dto = await svc.signedUploadUrl('table-files', real, { maxBytes: 1024, mime: MIME });
    console.log(`real code signed a policy with fields: ${Object.keys(dto.fields).sort().join(', ')}`);
    const r = await postForm(dto, BODY, MIME);
    report('real signedUploadUrl form', r);
    if (r.status < 200 || r.status >= 300) failed++;
    else {
      const info = await svc.objectInfo('table-files', real);
      const ok = info && info.size === BODY.length && info.mime === MIME;
      console.log(`${ok ? 'PASS' : 'FAIL'} objectInfo: ${info ? `size ${info.size}, type ${info.mime}` : 'no object'}`);
      if (!ok) failed++;
      const again = await postForm(dto, 'SWAPPED\n', MIME);
      console.log(`INFO re-POST of the same policy to the same key: HTTP ${again.status}${again.error ? ` ${again.error}` : ''} (${again.status >= 200 && again.status < 300 ? 'overwrite accepted: the form is not create-only' : 'refused'})`);
    }
    // 2. hand-built shapes, to see which part GCS objects to
    const eq = ['eq', '$Content-Type', MIME];
    const size = ['content-length-range', 0, 1024];
    const shapes = [
      ['old-shape (generation-match field + eq)', { conditions: [size, eq], fields: { 'Content-Type': MIME, 'x-goog-if-generation-match': '0' } }],
      ['field+eq (two conditions on Content-Type)', { conditions: [size, eq], fields: { 'Content-Type': MIME } }],
      ['field-only (one condition; what the server signs now)', { conditions: [size], fields: { 'Content-Type': MIME } }],
      ['type-cond-only', { conditions: [size, eq], fields: {} }],
      ['size-only', { conditions: [size], fields: {} }],
    ];
    for (const [label, opts] of shapes) {
      try {
        const d = await lib(`${prefix}${label.split(' ')[0].replace(/[^a-z-]/g, '')}.txt`, opts);
        report(`shape ${label}`, await postForm(d, BODY, MIME));
      } catch (e) {
        console.log(`FAIL shape ${label}: could not sign (${e?.name ?? 'error'})`);
      }
    }
  } catch (e) {
    failed++;
    console.log(`FAIL error ${e?.code ?? ''} ${e?.name ?? ''} ${String(e?.message ?? '').split('\n')[0].slice(0, 120)}`.replace(/https?:\/\/\S+/g, '<url>'));
  } finally {
    await svc.removePrefix('table-files', prefix).then(
      () => console.log(`cleanup: removed ${prefix}`),
      () => console.log(`cleanup FAILED: remove ${prefix} by hand`),
    );
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
