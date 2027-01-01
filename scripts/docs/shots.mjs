#!/usr/bin/env node
// Screenshots of the Sample Ops workspace for the README and the concept pages.
//   node scripts/docs/shots.mjs [--manifest scripts/docs/shots.json] [--only <id,...>] [--out docs/assets/shots] [--check]
// env (all required, no defaults: the shared dev ports belong to whoever else runs on this box):
//      WB_BUILDER_URL, WB_OPS_URL, WB_ADMIN_URL, WB_SERVER_URL (the URLs of the stack you own),
//      WB_SHOTS_PASSWORD (the demo user's password, never an argument), WB_SHOTS_EMAIL (default: the first technician in the Sample Ops e2e fixtures;
//      set it to a seeded user such as owner@sample-ops.example.test). A manifest entry may list `open`: selectors clicked in order after `path` loads,
//      because the apps address tables, workflows and forms by id, not key.
// Exit: 0 ok, 1 capture failures or --check mismatches, 2 usage or an invalid manifest, 3 environment
//       (stack unreachable, non-local URL, workspace not sample-ops, no password, Playwright browser missing).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkShots, fileOf, parseManifest, WORKSPACE } from './lib/shots-manifest.mjs';
import { EnvError, listFiles } from './lib/walk.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXED_TIME = '2026-01-15T10:00:00Z';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

class Usage extends Error {}

function parseArgs(argv) {
  const o = { manifest: 'scripts/docs/shots.json', only: null, out: 'docs/assets/shots', check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Usage(`${a} needs a value`);
      return v;
    };
    if (a === '--check') o.check = true;
    else if (a === '--manifest') o.manifest = val();
    else if (a === '--out') o.out = val();
    else if (a === '--only') {
      o.only = val().split(',').filter(Boolean);
      if (!o.only.length) throw new Usage('--only needs at least one id');
    }
    else throw new Usage(`unknown argument ${a}`);
  }
  return o;
}

export const isLocalUrl = (raw) => {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_HOSTS.has(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
};

// Each base URL is checked as given, then reduced to its origin (no trailing slash, path or query).
const baseUrls = (env) => {
  const raw = { builder: env.WB_BUILDER_URL, ops: env.WB_OPS_URL, admin: env.WB_ADMIN_URL, server: env.WB_SERVER_URL };
  for (const [name, u] of Object.entries(raw)) if (!u) throw new EnvError(`WB_${name.toUpperCase()}_URL is not set: export the URL of the stack you own (there is no default)`);
  for (const [name, u] of Object.entries(raw)) if (!isLocalUrl(u)) throw new EnvError(`the ${name} URL is not a local address; shots only run against a stack on this machine`);
  return Object.fromEntries(Object.entries(raw).map(([k, u]) => [k, new URL(u).origin]));
};

// The demo user's email: WB_SHOTS_EMAIL, else the first email in the Sample Ops technicians fixture.
function demoEmail(env) {
  if (env.WB_SHOTS_EMAIL) return env.WB_SHOTS_EMAIL;
  const p = path.join(ROOT, 'examples/sample-ops/e2e/fixtures/20-technicians.yaml');
  const m = fs.existsSync(p) ? /^\s*(?:-\s*)?email:\s*"?([^\s"]+)"?\s*$/m.exec(fs.readFileSync(p, 'utf8')) : null;
  if (!m) throw new EnvError('no demo user: set WB_SHOTS_EMAIL or restore examples/sample-ops/e2e/fixtures/20-technicians.yaml');
  return m[1];
}

async function apiSignIn(server, origin, email, password) {
  let res;
  try {
    res = await fetch(`${server}/v1/auth/sign-in/email`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ email, password }) });
  } catch {
    throw new EnvError(`the server is unreachable at ${server}`);
  }
  if (!res.ok) throw new EnvError(`the demo user could not sign in (HTTP ${res.status})`);
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const tr = await fetch(`${server}/v1/auth/token`, { redirect: 'manual', headers: { cookie } }).catch(() => null);
  const body = tr?.ok ? await tr.json().catch(() => ({})) : {};
  if (typeof body.token !== 'string') throw new EnvError('the server gave no access token');
  return body.token;
}

// The spec names GET /v1/me, which the server does not have; GET /v1/workspaces (the caller's active workspaces) is the same check.
async function assertSampleOps(server, token) {
  const res = await fetch(`${server}/v1/workspaces`, { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
  const list = res?.ok ? await res.json().catch(() => null) : null;
  if (!Array.isArray(list)) throw new EnvError('could not list the demo user\'s workspaces');
  if (!list.some((w) => w && w.slug === WORKSPACE)) throw new EnvError(`the demo user is not in the ${WORKSPACE} workspace; refusing to capture anything else`);
}

async function loadPlaywright() {
  try {
    return await import('@playwright/test');
  } catch {
    try {
      return await import('playwright');
    } catch {
      throw new EnvError('Playwright is not installed: run npm ci, then npx playwright install chromium');
    }
  }
}

async function capture(shots, o, urls, email, password) {
  const pw = await loadPlaywright();
  let browser;
  try {
    browser = await pw.chromium.launch();
  } catch {
    throw new EnvError('the Playwright browser is missing: run npx playwright install chromium');
  }
  const failures = [];
  const done = [];
  try {
    for (const s of shots) {
      const base = urls[s.app];
      const ctx = await browser.newContext({ viewport: { width: s.viewport[0], height: s.viewport[1] }, colorScheme: s.theme, reducedMotion: 'reduce' });
      try {
        const page = await ctx.newPage();
        await page.clock.setFixedTime(FIXED_TIME);
        await page.goto(`${base}/login`);
        const form = page.locator('form', { has: page.locator('#login-password') });
        await form.locator('#login-email').fill(email);
        await form.locator('#login-password').fill(password);
        await form.locator('button[type=submit]').click();
        await page.waitForURL((u) => !/\/login(\?|$)/.test(u.pathname + u.search), { timeout: 30_000 });
        // next dev compiles a page on its first visit: allow for it
        await page.goto(`${base}${s.path}`, { timeout: 120_000 });
        // tables, workflows and reports are addressed by id (made at seed time): reach them by clicking from the page the manifest names
        for (const sel of s.open ?? []) await page.locator(sel).first().click({ timeout: 120_000 });
        await page.waitForSelector(s.waitFor, { timeout: 120_000 });
        await page.evaluate(() => document.fonts.ready);
        const file = path.join(o.out, `${s.id}.png`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        await page.screenshot({ path: file });
        done.push(s.id);
      } catch (e) {
        failures.push(`${s.id}: ${String(e?.message ?? e).split('\n')[0].replaceAll(password, '***')}`);
      } finally {
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
  return { done, failures };
}

export async function main(argv, env = process.env, log = console) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    log.error(`shots: ${e.message}`);
    return 2;
  }
  const manifestPath = path.resolve(ROOT, o.manifest);
  if (!fs.existsSync(manifestPath)) {
    log.error(`shots: no manifest at ${o.manifest}`);
    return 2;
  }
  const { shots, errors } = parseManifest(fs.readFileSync(manifestPath, 'utf8'));
  if (errors.length) {
    for (const e of errors) log.error(`shots: ${e}`);
    return 2;
  }
  if (o.only) {
    const unknown = o.only.filter((id) => !shots.some((s) => s.id === id));
    if (unknown.length) {
      log.error(`shots: unknown id ${unknown.join(', ')}`);
      return 2;
    }
  }
  const picked = o.only ? shots.filter((s) => o.only.includes(s.id)) : shots;
  try {
    if (o.check) {
      const files = listFiles(ROOT);
      const problems = checkShots({ shots, files, read: (p) => fs.readFileSync(path.join(ROOT, p), 'utf8'), bytes: (p) => fs.readFileSync(path.join(ROOT, p)) });
      for (const p of problems) log.error(`shots --check: ${p}`);
      if (problems.length) return 1;
      log.log(`shots --check: ok (${shots.length} shots)`);
      return 0;
    }
    const urls = baseUrls(env);
    const password = env.WB_SHOTS_PASSWORD;
    if (!password) throw new EnvError('WB_SHOTS_PASSWORD is not set (the demo user\'s password is read from the environment, never from an argument)');
    const email = demoEmail(env);
    const token = await apiSignIn(urls.server, urls.ops, email, password);
    await assertSampleOps(urls.server, token);
    const { done, failures } = await capture(picked, o, urls, email, password);
    for (const id of done) log.log(`shots: ${fileOf({ id })}`);
    for (const f of failures) log.error(`shots: ${f}`);
    return failures.length ? 1 : 0;
  } catch (e) {
    if (e instanceof EnvError) {
      log.error(`shots: ${e.message}`);
      return 3;
    }
    throw e;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
