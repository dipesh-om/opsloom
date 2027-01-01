// Platform API client for the seeders (track I, Task 3; 02-interfaces §8, §10, §11.5).
//
//   const alice = await apiAs('alice');
//   const mods = await alice.get(`/v1/workspaces/${WS.globex}/modules`);
//   await alice.post('/v1/tables/<id>/rows', body, { idempotencyKey: 'seed:rows:vehicles:MH12AB1001' });
//
// Retries: one token refresh on 401; up to 4 backoff retries (100, 200, 400, 800 ms) on 429 and 503. Refuses
// non-local PLATFORM_URL unless SEED_ALLOW_REMOTE=1.
//
// Env (process.env first, then an untracked `.env.db` / `.env.seed` in the repo root; values are never printed):
//   BUILDER_URL               the Origin Better Auth checks on sign-in (required, no default)
//   PLATFORM_URL or PORT      required, no default (the server's base URL, or the port on 127.0.0.1). Ports 3001-3003
//                             belong to the shared dev stack and are refused unless SEED_ALLOW_SHARED_PORT=1.

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signInForToken } from '../../lib/better-auth-token.mjs';
import { demoPassword } from './demo-password.mjs';

/** The 14 seeded users (02 §10); every one signs in as `<name>@example.com` with PASSWORD. */
export const SEED_USERS = Object.freeze([
  'alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'gita', 'hari', 'isha', 'jaya', 'kiran', 'leela', 'mohan', 'zed',
]);
/** The public local-dev password; sign-in uses `demoPassword(env)` (SEED_DEMO_PASSWORD_FILE overrides it, and a live run requires the file). */
export const PASSWORD = 'password123';
/** SEED.ws (02 §10). */
export const WS = Object.freeze({
  globex: 'bbbbbbbb-0000-0000-0000-000000000001',
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** Parses `KEY=value` lines (optional quotes, `#` comments, `export ` prefix). */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** Fills `process.env` from the untracked env files without overriding what is already set. */
export function loadSeedEnv(root = REPO_ROOT, env = process.env) {
  for (const name of ['.env.db', '.env.seed']) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, name), 'utf8');
    } catch {
      continue;
    }
    for (const [k, v] of Object.entries(parseEnvFile(text))) if (env[k] === undefined) env[k] = v;
  }
  return env;
}

/** `'<status> <code>: <message>'` from a response body (the platform envelope `{code, message}`). */
export function formatApiError(status, body) {
  let code = 'error';
  let message = '';
  const b = body && typeof body === 'object' ? body : null;
  const env = b && typeof b.error === 'object' && b.error ? b.error : b;
  if (env) {
    if (typeof env.code === 'string') code = env.code;
    if (typeof env.message === 'string') message = env.message;
    else if (Array.isArray(env.message)) message = env.message.join('; ');
  } else if (typeof body === 'string') {
    message = body.slice(0, 300);
  }
  // the fields a 422 refused ("code: Already used by CTY-0003"), so the message says which value was wrong
  const fields = env?.details?.errors && typeof env.details.errors === 'object' ? Object.entries(env.details.errors).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('; ') : '';
  return `${status} ${code}: ${message}${fields ? ` (${fields})` : ''}`;
}

/** An Idempotency-Key: 8-128 characters of A-Z a-z 0-9 _ . : - (anything else in a natural key becomes `_`). */
export function idemKey(...parts) {
  const k = parts.join(':').replace(/[^A-Za-z0-9_.:-]/g, '_');
  return k.length <= 128 ? k : `${k.slice(0, 100)}:${createHash('sha1').update(k).digest('hex').slice(0, 20)}`;
}
/** The 422 a Function check returns when the server's 2 s binding limit is hit under load (the same call succeeds a moment later). */
export const isTransientCheckError = (err) =>
  err?.status === 422 && /Binding resolution took longer than 2 s|The request is not ready yet, try again in a moment/.test(String(err.message));

/** The server's fixed 2 s binding limit (`binding_limit`), hit under load by a check, a form, an effect or a plain write; the same call succeeds a moment later. */
export const isBindingTimeout = (status, body) => {
  const env = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : body;
  return status >= 400 && typeof env?.message === 'string' && /Binding resolution took longer than 2 s/.test(env.message);
};
export const BINDING_RETRY_DELAYS = [1000, 2000, 4000, 8000, 8000];

/**
 * Fires transition `key` of run `runId` as `api`'s user. Retries on a transient binding-limit check failure after 1, 3, 6, 10 and 15 s, then
 * throws the last error (same Idempotency-Key: a failed attempt stores nothing); any other error is thrown at once.
 * @param {{post: Function}} api
 * @param {{input?: object; idempotencyKey?: string; delays?: number[]; sleep?: (ms: number) => Promise<void>}} [o]
 */
export async function fireTransition(api, runId, key, { input = {}, idempotencyKey, delays = [1000, 3000, 6000, 10000, 15000], sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let n = 0; ; n++) {
    try {
      return await api.post(`/v1/runs/${runId}/transitions/${key}`, { input }, idempotencyKey ? { idempotencyKey } : undefined);
    } catch (err) {
      if (!isTransientCheckError(err) || n >= delays.length) throw err;
      await sleep(delays[n]);
    }
  }
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Throws unless `url` is local (127.0.0.1, localhost, ::1), or SEED_ALLOW_REMOTE=1. */
export function assertLocalUrl(url, name, env) {
  if (env.SEED_ALLOW_REMOTE === '1') return;
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (!LOCAL_HOSTS.has(host)) throw new Error(`${name} host ${host} is not local; refusing to seed (set SEED_ALLOW_REMOTE=1 to override)`);
}

/**
 * True only for a GCS V4 signed POST policy aimed at one of the buckets in `SEED_GCS_BUCKETS` (comma-separated, exact names; unset or
 * empty means GCS is not allowed). The URL is parsed, never pattern-matched: scheme exactly https, host exactly storage.googleapis.com,
 * no userinfo, no port, no query or fragment, and the path is `/<bucket>` (or `/<bucket>/`) with the bucket in the list. The response must
 * also look like the policy the server's GCS backend returns (`policy` and `x-goog-signature` fields); the DTO carries no backend field.
 * Used for the signed upload URL only: no credential of the seed session goes to that host, and every other URL stays loopback-only.
 */
export function isAllowedGcsUpload(signed, env) {
  const buckets = (env.SEED_GCS_BUCKETS ?? '').split(',').map((b) => b.trim()).filter(Boolean);
  if (buckets.length === 0 || typeof signed?.url !== 'string') return false;
  let u;
  try {
    u = new URL(signed.url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.hostname !== 'storage.googleapis.com' || u.port !== '' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return false;
  const m = /^\/([^/]+)\/?$/.exec(u.pathname);
  if (!m || !buckets.includes(m[1])) return false;
  // the string that is sent must be the canonical one (no dot segments, escapes, backslashes, upper-case host): what was checked is what fetch connects to
  if (signed.url !== `https://storage.googleapis.com/${m[1]}` && signed.url !== `https://storage.googleapis.com/${m[1]}/`) return false;
  const f = signed.fields ?? {};
  return typeof f.policy === 'string' && typeof f['x-goog-signature'] === 'string';
}

/**
 * Uploads `buf` through a `SignedUploadDTO` ({url, fields, method}, the platform's upload-url routes; local storage and GCS
 * share it): a multipart POST to `signed.url` with every field first and the file last. The url must be local like the rest of the
 * seeder, or (prod, STORAGE_BACKEND=gcs) a signed GCS policy for a bucket in SEED_GCS_BUCKETS (`isAllowedGcsUpload`); SEED_ALLOW_REMOTE
 * is unchanged. The request carries the form only (no Authorization, cookie or other header of the seed session) and a redirect is an
 * error. Throws with the status (never the signed url).
 */
export async function uploadSignedFile(signed, buf, mime, name, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const gcs = isAllowedGcsUpload(signed, env);
  if (!gcs) assertLocalUrl(signed.url, 'signed upload URL', env);
  const form = new FormData();
  for (const [k, v] of Object.entries(signed.fields ?? {})) form.append(k, v);
  form.append('file', new Blob([buf], { type: signed.fields?.['Content-Type'] ?? mime }), name); // the part agrees with the type the policy pins
  const res = await fetchImpl(signed.url, { method: signed.method ?? 'POST', body: form, ...(gcs ? { redirect: 'error' } : {}) });
  if (!res.ok) throw new Error(`upload of ${name} failed: ${res.status} ${gcsErrorSummary(await res.text())}`);
}

/**
 * The `<Code>` and `<Details>` of a GCS XML error (`InvalidPolicyDocument`, `Policy Condition failed: ...`), which a plain 200-character
 * cut of the body loses (the XML prolog and message come first). Anything else is cut to 200 characters. Never holds the signed url.
 */
export function gcsErrorSummary(body) {
  const pick = (tag) => new RegExp(`<${tag}>([^<]{0,300})</${tag}>`).exec(body)?.[1]?.trim();
  const code = pick('Code');
  const details = pick('Details');
  if (!code && !details) return body.slice(0, 200);
  return [code && `Code=${code}`, details && `Details=${details.slice(0, 300)}`].filter(Boolean).join(' ');
}

function resolveConfig(env) {
  if (!env.PLATFORM_URL && !env.PORT) throw new Error('PLATFORM_URL (or PORT) is not set: the seeder has no default server, set it to the stack you own');
  const baseUrl = (env.PLATFORM_URL || `http://127.0.0.1:${env.PORT}`).replace(/\/$/, '');
  let port = '';
  try {
    port = new URL(baseUrl).port;
  } catch {
    // assertLocalUrl reports the invalid URL below
  }
  if (['3001', '3002', '3003'].includes(port) && env.SEED_ALLOW_SHARED_PORT !== '1') throw new Error(`PLATFORM_URL port ${port} is reserved for the shared dev stack; refusing to seed (SEED_ALLOW_SHARED_PORT=1 is the explicit opt-in for a deployed stack on that port)`);
  assertLocalUrl(baseUrl, 'PLATFORM_URL', env);
  return { baseUrl };
}

async function readBody(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Better Auth sign-in (spec 9.10); returns the access token. Throws without echoing the password. */
export async function signInToken(user, { fetch: f = globalThis.fetch, env = loadSeedEnv(), email, password } = {}) {
  // an explicit `email` (the bulk stress users `stress<nnnn>@example.test`, password `password123`) bypasses the seed-user list
  if (!email && !SEED_USERS.includes(user)) throw new Error(`unknown seed user ${JSON.stringify(user)}`);
  const { baseUrl } = resolveConfig(env);
  return signInForToken(baseUrl, email ?? `${user}@example.com`, password ?? demoPassword(env), { origin: env.BUILDER_URL, fetch: f });
}

const RATE_LIMIT_ATTEMPTS = 12;
const RETRY_AFTER_CAP_MS = 65_000;

/** The `Retry-After` header of a response in ms (delta-seconds form), or undefined when absent or not a number. */
function retryAfterMs(res) {
  const raw = res.headers?.get?.('retry-after');
  const secs = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(secs) && secs >= 0 ? secs * 1000 : undefined;
}

/**
 * A `/v1` client acting as `user`. Every method returns the parsed JSON body (null for 204) and throws
 * `Error('<status> <code>: <message>')` on a non-2xx response. `opts.idempotencyKey` sends `Idempotency-Key`
 * (Interface note 28). The error carries `.status`, `.code` and `.body`.
 * @param {string} user one of SEED_USERS
 * @param {{fetch?: typeof fetch; env?: Record<string, string | undefined>; sleep?: (ms: number) => Promise<void>; jitter?: () => number}} [deps]
 * @returns {Promise<{user: string; get: Function; post: Function; put: Function; patch: Function; del: Function}>}
 */
export async function apiAs(user, deps = {}) {
  const f = deps.fetch ?? globalThis.fetch;
  const env = deps.env ?? loadSeedEnv();
  const { baseUrl } = resolveConfig(env);
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const bindingDelays = deps.bindingDelays ?? BINDING_RETRY_DELAYS;
  const log = deps.log ?? ((line) => console.warn(line));
  const jitter = deps.jitter ?? (() => Math.floor(Math.random() * 500));
  const login = { fetch: f, env, email: deps.email, password: deps.password };
  let token = await signInToken(user, login);

  async function call(method, p, body, opts = {}) {
    let refreshed = false;
    let slow = 0;
    let limited = 0;
    let res;
    let parsed;
    for (let attempt = 0; ; attempt++) {
      const headers = { authorization: `Bearer ${token}` };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey;
      res = await f(`${baseUrl}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      parsed = await readBody(res);
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        token = await signInToken(user, login);
        continue;
      }
      if (res.status === 429 && limited < RATE_LIMIT_ATTEMPTS) {
        // the per-user limit is 300/min: wait what the server asks (Retry-After, capped), else back off up to 10 s
        const asked = retryAfterMs(res);
        await sleep(asked === undefined ? Math.min(100 * 2 ** limited, 10_000) : Math.min(asked + jitter(), RETRY_AFTER_CAP_MS));
        limited++;
        continue;
      }
      if (res.status === 503 && attempt < 4) {
        await sleep(100 * 2 ** attempt);
        continue;
      }
      if (isBindingTimeout(res.status, parsed) && slow < bindingDelays.length && (opts.idempotencyKey || (method !== 'POST' && method !== 'PATCH'))) {
        // the failed attempt stored nothing (same Idempotency-Key), so the call is repeated as it was; after the last retry the error is thrown
        log(`  retry ${slow + 1}/${bindingDelays.length} in ${bindingDelays[slow] / 1000} s: ${method} ${p} hit the 2 s binding limit`);
        await sleep(bindingDelays[slow++]);
        continue;
      }
      break;
    }
    if (!res.ok) {
      const err = new Error(formatApiError(res.status, parsed));
      err.status = res.status;
      err.code = parsed && typeof parsed === 'object' ? (parsed.code ?? parsed.error?.code) : undefined;
      err.body = parsed;
      throw err;
    }
    return parsed;
  }

  return {
    user,
    get: (p, opts) => call('GET', p, undefined, opts),
    post: (p, body, opts) => call('POST', p, body ?? {}, opts),
    put: (p, body, opts) => call('PUT', p, body ?? {}, opts),
    patch: (p, body, opts) => call('PATCH', p, body ?? {}, opts),
    del: (p, opts) => call('DELETE', p, undefined, opts),
  };
}
