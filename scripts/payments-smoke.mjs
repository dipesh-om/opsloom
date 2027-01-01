#!/usr/bin/env node
// PAY-GAP-9: payment sandbox smoke run. Confirms or names every UNVERIFIED provider assumption of the Razorpay and Cashfree connectors.
//
// Usage:  npm run build -w @wb/server && npm run smoke:payments -- --provider razorpay|cashfree|all [--out out/smoke]
// Env (names only; sandbox / test-mode keys, set by the human as CI secrets, never printed):
//   RAZORPAY_TEST_KEY_ID, RAZORPAY_TEST_KEY_SECRET
//   CASHFREE_TEST_APP_ID, CASHFREE_TEST_SECRET   (optional CASHFREE_TEST_TERMINAL: without it the terminal assumptions A4 and A6 are skipped
//   and the orders are made without a terminal; optional CASHFREE_TEST_API_BASE, must be a sandbox host)
// Refuses a live key (Razorpay `rzp_live_`) and any Cashfree base URL that is not the sandbox host. The request bodies, the status
// mappers and the webhook functions are the SHIPPED connector functions (read from apps/server/dist, so build the server first); only the
// HTTP send is local. Report: out/smoke/payments-<provider>-<yyyy-mm-dd>.json = {provider, ranAt, results: [{assumption, status, field?,
// expected?, got?, reason?}]}, status confirmed | drift | skipped | error. Exit 1 on any drift, 2 on a refusal, bad setup or an unexpected error
// (the report is still written, with an `error` result for every assumption that did not run), 0 otherwise.
// A step the sandbox cannot simulate is `skipped` with its reason, never `confirmed`.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

export const ENV_NAMES = {
  razorpay: ['RAZORPAY_TEST_KEY_ID', 'RAZORPAY_TEST_KEY_SECRET'],
  cashfree: ['CASHFREE_TEST_APP_ID', 'CASHFREE_TEST_SECRET'],
};
/** Env names that are used when present; every value of ENV_NAMES, these and the API base are redacted from any error text. */
export const OPTIONAL_ENV_NAMES = ['CASHFREE_TEST_TERMINAL', 'CASHFREE_TEST_API_BASE'];
const NO_TERMINAL = 'no CASHFREE_TEST_TERMINAL';
/** Providers whose smoke is parked by decision (H-PAY-10: no Cashfree sandbox keys for now): reported `skipped (parked)`, never run, never a failure. Unpark by emptying this list. */
export const PARKED_PROVIDERS = ['cashfree'];
const PARKED = 'parked (H-PAY-10)';
export const RAZORPAY_BASE = 'https://api.razorpay.com/v1';
export const CASHFREE_SANDBOX_BASE = 'https://sandbox.cashfree.com/pg';
const CASHFREE_API_VERSION = '2026-01-01';

/** The assumption ids each provider's connector sources mention; the test greps the sources and fails when one has no entry here. */
export const ASSUMPTION_IDS = {
  razorpay: ['A1', 'A2', 'A3', 'A10', 'A11', 'A14'],
  cashfree: ['A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A11', 'A12', 'A13', 'A15', 'A16', 'A17', 'A-PG2-1'],
};

export class Refusal extends Error {}

/** Pure: throws Refusal for a live Razorpay key. */
export function assertRazorpayKey(keyId) {
  if (typeof keyId !== 'string' || keyId === '') throw new Refusal('RAZORPAY_TEST_KEY_ID is required');
  if (keyId.startsWith('rzp_live_')) throw new Refusal('refusing a live Razorpay key (rzp_live_)');
  if (!keyId.startsWith('rzp_test_')) throw new Refusal('the Razorpay key id must be a test key (rzp_test_)');
}

/** Pure: throws Refusal unless the Cashfree base URL is the https sandbox host. */
export function assertCashfreeBase(base) {
  let u;
  try {
    u = new URL(base);
  } catch {
    throw new Refusal('the Cashfree base URL is not a URL');
  }
  if (u.hostname === 'api.cashfree.com') throw new Refusal('refusing the Cashfree production base URL');
  if (u.protocol !== 'https:' || u.hostname !== 'sandbox.cashfree.com') throw new Refusal('the Cashfree base URL is not the sandbox host');
}

const result = (assumption, status, rest = {}) => ({ assumption, status, ...rest });
const confirmed = (a) => result(a, 'confirmed');
const skipped = (a, reason) => result(a, 'skipped', { reason });
const drift = (a, field, expected, got) => result(a, 'drift', { field, expected, got });
const errored = (a, reason) => result(a, 'error', { reason });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const kind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** Pure: one drift on the first field of `obj` whose type is not the expected one, else confirmed. */
export function expectFields(assumption, obj, fields) {
  if (!isObj(obj)) return drift(assumption, '(body)', 'object', kind(obj));
  for (const [field, want] of Object.entries(fields)) if (kind(obj[field]) !== want) return drift(assumption, field, want, kind(obj[field]));
  return confirmed(assumption);
}

/** Pure: `text` with every non-empty value of the env keys, its base64 form and the base64 of each `id:secret` pair replaced by ***. Reads `env` at call time. */
export function redact(text, env) {
  const names = [...Object.values(ENV_NAMES).flat(), ...OPTIONAL_ENV_NAMES];
  const secrets = new Set();
  for (const n of names) {
    const v = env[n];
    if (typeof v !== 'string' || v === '') continue;
    secrets.add(v);
    secrets.add(Buffer.from(v).toString('base64'));
    secrets.add(encodeURIComponent(v));
  }
  for (const [a, b] of [['RAZORPAY_TEST_KEY_ID', 'RAZORPAY_TEST_KEY_SECRET'], ['CASHFREE_TEST_APP_ID', 'CASHFREE_TEST_SECRET']]) {
    if (env[a] && env[b]) secrets.add(Buffer.from(`${env[a]}:${env[b]}`).toString('base64'));
  }
  let out = String(text);
  for (const v of [...secrets].sort((x, y) => y.length - x.length)) out = out.split(v).join('***');
  return out;
}

/** Pure: `file:line` of the first stack frame in this script or the shipped connector build (a repo-relative path), else null. */
export function firstFrame(err) {
  const lines = typeof err?.stack === 'string' ? err.stack.split('\n') : [];
  for (const l of lines) {
    const m = /(?:file:\/\/)?([^\s()]*(?:scripts\/payments-smoke\.mjs|apps\/server\/dist\/[^\s():]+)):(\d+)(?::\d+)?\)?\s*$/.exec(l);
    if (m) return `${m[1].replace(/^.*?(scripts\/payments-smoke\.mjs|apps\/server\/dist\/)/, '$1')}:${m[2]}`;
  }
  return null;
}

/** Pure: one line for an unexpected error: name, the message and the first frame, with every key value redacted. */
export function describeError(err, env) {
  const name = err?.name ?? 'error';
  // redact first, then cut: a value that crosses the cut would no longer match
  const message = typeof err?.message === 'string' ? redact(err.message, env).slice(0, 300) : '';
  const frame = firstFrame(err);
  return redact(`${name}: ${message}${frame ? ` at ${frame}` : ''}`, env);
}

/** A guarded fetch: JSON in and out, Basic or header auth, nothing logged. `fetchImpl` is injectable. */
export function makeHttp({ base, headers, fetchImpl = fetch }) {
  return async (method, path, { query, body } = {}) => {
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    const res = await fetchImpl(`${base}${path}${qs}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try {
      json = text === '' ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    if (res.status === 401 || res.status === 403) throw new Refusal(`the provider refused the credentials (HTTP ${res.status})`);
    return { status: res.status, json, text };
  };
}

const NOT_OBSERVABLE = 'no sandbox webhook delivery is available to this run (no tunnel): only the shipped parser is exercised offline';

// ---- Razorpay ---------------------------------------------------------------------------------------------------------

export async function runRazorpay({ http, shipped, now = new Date(), sink = [] }) {
  const out = sink;
  const s = shipped.razorpay;
  const ref = `smoke${now.getTime().toString(36)}`;
  const input = { reference: ref, amountMinor: 100, description: 'payments smoke', customer: { email: 'smoke@example.test' }, notify: { sms: false, email: false }, allowPartial: false, minFirstPartialMinor: undefined, expiresInMinutes: 30, callbackUrl: undefined };
  const created = await http('POST', '/payment_links/', { body: s.createBody(input, ref, Math.floor(now.getTime() / 1000) + 30 * 60) });
  const link = created.json;
  if (created.status < 200 || created.status >= 300 || !isObj(link) || typeof link.id !== 'string') {
    const d = drift('A3', 'POST /payment_links/ answer', '2xx with a link id', `HTTP ${created.status}`);
    return [d, ...ASSUMPTION_IDS.razorpay.filter((a) => a !== 'A3').map((a) => skipped(a, 'the link could not be created'))];
  }
  // A3: lookup by reference_id
  const found = await http('GET', '/payment_links/', { query: { reference_id: ref } });
  const hit = isObj(found.json) && Array.isArray(found.json.payment_links) ? found.json.payment_links.find((l) => isObj(l) && l.reference_id === ref) : undefined;
  const entity = hit && hit.id === link.id ? expectFields('A3', hit, { id: 'string', reference_id: 'string', status: 'string', amount: 'number', amount_paid: 'number', currency: 'string' }) : drift('A3', 'payment_links[].reference_id', 'the link just created', found.status >= 200 && found.status < 300 ? 'not listed' : `HTTP ${found.status}`);
  out.push(entity.status === 'confirmed' && s.mapLinkStatus(hit.status) === null ? drift('A3', 'status', 'a known link status', String(hit.status)) : entity);
  // A2: resend by email
  const resend = await http('POST', `/payment_links/${encodeURIComponent(link.id)}/notify_by/email`);
  out.push(resend.status >= 200 && resend.status < 300 && isObj(resend.json) && resend.json.success === true ? confirmed('A2') : resend.status === 404 ? drift('A2', 'route notify_by/email', '2xx {success:true}', 'HTTP 404') : skipped('A2', `the sandbox answered HTTP ${resend.status}; the route exists but the send was not accepted`));
  // A1: cancel
  const cancel = await http('POST', `/payment_links/${encodeURIComponent(link.id)}/cancel`);
  out.push(cancel.status >= 200 && cancel.status < 300 && isObj(cancel.json) && cancel.json.status === 'cancelled' ? confirmed('A1') : drift('A1', 'status after cancel', 'cancelled', cancel.status >= 200 && cancel.status < 300 ? String(cancel.json?.status) : `HTTP ${cancel.status}`));
  // A11 is the nesting of the WEBHOOK payload (payload.payment_link.entity...), which a REST call cannot show
  out.push(skipped('A10', NOT_OBSERVABLE), skipped('A11', NOT_OBSERVABLE), skipped('A14', 'retry timing is only observable from real failed deliveries'));
  // paying a payment link and refunding it cannot be driven through the sandbox API, so those steps are not run (no assumption id depends on them)
  return out;
}

// ---- Cashfree ---------------------------------------------------------------------------------------------------------

const TERMINAL_REQUIRED = ['cf_terminal_id', 'terminal_id', 'terminal_type', 'terminal_status'];
const TERMINAL_OPTIONAL = ['terminal_name', 'terminal_phone_no', 'terminal_email', 'terminal_vpa'];

/** Pure: A4, the eight field names the connector reads from the terminal lookup (cashfree.terminals.service.ts parseTerminal). */
export function checkTerminal(term, cfTerminalId) {
  if (term.status !== 200) return drift('A4', 'GET /terminal/{cf_terminal_id}', 'HTTP 200', `HTTP ${term.status}`);
  const t = term.json;
  if (!isObj(t)) return drift('A4', '(body)', 'object', kind(t));
  for (const f of TERMINAL_REQUIRED) if (kind(t[f]) !== 'string') return drift('A4', f, 'string', kind(t[f]));
  if (String(t.cf_terminal_id) !== cfTerminalId) return drift('A4', 'cf_terminal_id', cfTerminalId, 'a different id');
  for (const f of TERMINAL_OPTIONAL) if (t[f] !== undefined && t[f] !== null && kind(t[f]) !== 'string') return drift('A4', f, 'string', kind(t[f]));
  const unseen = TERMINAL_OPTIONAL.filter((f) => t[f] === undefined || t[f] === null);
  return unseen.length === 0 ? confirmed('A4') : skipped('A4', `the four required names are confirmed, but this terminal carries no ${unseen.join(', ')}, so those names are not confirmed`);
}

export async function runCashfree({ http, shipped, terminal, now = new Date(), sink = [] }) {
  const out = sink;
  const c = shipped.cashfree;
  const hasTerminal = typeof terminal === 'string' && terminal !== '';
  const term = hasTerminal ? await http('GET', `/terminal/${encodeURIComponent(terminal)}`) : null;
  out.push(hasTerminal ? checkTerminal(term, terminal) : skipped('A4', NO_TERMINAL));
  const orderId = `smk${now.getTime().toString(36)}`;
  const wireTerminal = { terminalRef: isObj(term?.json) && typeof term.json.terminal_id === 'string' ? term.json.terminal_id : terminal ?? '', cfTerminalId: terminal ?? '', phone: null };
  // without a terminal the orders are plain orders: the shipped body minus its `terminal` block
  const makeBody = (id, minutes) => {
    const full = c.orderBody({ providerReference: id, requestId: id, amountMinor: 100, expiresAt: new Date(now.getTime() + minutes * 60 * 1000), customer: { id: 'smoke-customer', contact: '9000000000', name: 'Smoke Test' } }, wireTerminal);
    if (hasTerminal) return full;
    const { terminal: _terminal, ...plain } = full;
    return plain;
  };
  const body = makeBody(orderId, 16);
  const order = await http('POST', '/orders', { body });
  if (order.status < 200 || order.status >= 300 || !isObj(order.json)) {
    return [...out, drift('A16', 'POST /orders', '2xx with a numeric order_amount', `HTTP ${order.status}`), ...ASSUMPTION_IDS.cashfree.filter((a) => !['A4', 'A16'].includes(a)).map((a) => skipped(a, 'the order could not be created'))];
  }
  out.push(typeof body.order_amount === 'number' ? confirmed('A16') : drift('A16', 'order_amount', 'number', kind(body.order_amount)));
  // A17: the 15 minute minimum expiry is bracketed (16 minutes was accepted above, 14 must be refused) and a duplicate order id answers 409
  const dup = await http('POST', '/orders', { body });
  const shortId = `${orderId}s`;
  const short = await http('POST', '/orders', { body: makeBody(shortId, 14) });
  if (short.status >= 200 && short.status < 300) await http('PATCH', `/orders/${encodeURIComponent(shortId)}`, { body: { order_status: 'TERMINATED' } });
  const a17 = dup.status !== 409 || !c.isDuplicateOrder({ status: dup.status, text: dup.text, headers: {} }) ? drift('A17', 'duplicate order_id status', 'HTTP 409', `HTTP ${dup.status}`) : short.status >= 200 && short.status < 300 ? drift('A17', 'minimum order expiry (14 minutes)', 'refused (4xx)', `HTTP ${short.status}`) : short.status >= 400 && short.status < 500 ? confirmed('A17') : skipped('A17', `the 14 minute order got HTTP ${short.status}, which is not a refusal`);
  out.push(a17);
  // A5: lookup and terminate
  const look = await http('GET', `/orders/${encodeURIComponent(orderId)}`);
  const lookOk = look.status === 200 && isObj(look.json) && c.mapOrderStatus(look.json.order_status) !== null;
  const term2 = await http('PATCH', `/orders/${encodeURIComponent(orderId)}`, { body: { order_status: 'TERMINATED' } });
  out.push(lookOk && term2.status >= 200 && term2.status < 300 && isObj(term2.json) && term2.json.order_status === 'TERMINATED' ? confirmed('A5') : drift('A5', lookOk ? 'order_status after PATCH' : 'order_status', 'a known status / TERMINATED', lookOk ? `HTTP ${term2.status}` : `HTTP ${look.status}`));
  // A6: the upi:// intent of the terminal transaction (a fresh order, as the terminated one cannot be paid)
  const orderId2 = `${orderId}b`;
  const order2 = await http('POST', '/orders', { body: { ...body, order_id: orderId2 } });
  const cfOrderId = isObj(order2.json) ? (order2.json.cf_order_id ?? null) : null;
  if (!hasTerminal) out.push(skipped('A6', NO_TERMINAL));
  else if (cfOrderId === null) out.push(skipped('A6', 'the second order carried no cf_order_id'));
  else {
    const tx = await http('POST', '/terminal/transactions', { body: c.qrBody(String(cfOrderId), terminal) });
    out.push(tx.status >= 200 && tx.status < 300 && isObj(tx.json) && typeof tx.json.payment_url === 'string' && tx.json.payment_url.startsWith('upi:') ? confirmed('A6') : drift('A6', 'payment_url', 'a string starting with upi:', tx.status >= 200 && tx.status < 300 ? kind(tx.json?.payment_url) : `HTTP ${tx.status}`));
    await http('PATCH', `/orders/${encodeURIComponent(orderId2)}`, { body: { order_status: 'TERMINATED' } });
  }
  // A-PG2-1: the payments list of an order; with no payment simulated the elements cannot be checked
  const pays = await http('GET', `/orders/${encodeURIComponent(orderId)}/payments`);
  if (pays.status === 200 && Array.isArray(pays.json) && pays.json.length > 0) out.push(expectFields('A-PG2-1', pays.json[0], { cf_payment_id: 'string', payment_status: 'string', payment_amount: 'number' }));
  else if (pays.status === 200 && Array.isArray(pays.json)) out.push(skipped('A-PG2-1', 'the sandbox cannot simulate a terminal payment here, so the list is empty and its elements cannot be checked'));
  else out.push(drift('A-PG2-1', 'GET /orders/{id}/payments', 'HTTP 200 with a JSON list', `HTTP ${pays.status}`));
  out.push(skipped('A7', 'x-ratelimit-retry is only sent on a 429, which a smoke run must not provoke'));
  out.push(skipped('A8', 'the connector sources give this assumption no description to check'));
  for (const a of ['A9', 'A11', 'A12', 'A13', 'A15']) out.push(skipped(a, NOT_OBSERVABLE));
  return out;
}

// ---- report and CLI ---------------------------------------------------------------------------------------------------

export function buildReport(provider, results, now = new Date()) {
  return { provider, ranAt: now.toISOString(), results };
}
export const reportPath = (out, provider, now = new Date()) => join(out, `payments-${provider}-${now.toISOString().slice(0, 10)}.json`);
export const hasDrift = (report) => report.results.some((r) => r.status === 'drift');

export function hasKeys(provider, env) {
  return ENV_NAMES[provider].every((n) => typeof env[n] === 'string' && env[n] !== '');
}

/** Pure: the compiled CJS exposes its functions only under `default` when imported from ESM; take both the named keys and `default`. */
export const unwrapModule = (ns) => ({ ...ns, ...(isObj(ns?.default) ? ns.default : {}) });

async function loadShipped() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps/server/dist/modules/integrations/payments');
  try {
    const rz = unwrapModule(await import(pathToFileURL(join(root, 'razorpay/razorpay.operations.js'))));
    const cf = unwrapModule(await import(pathToFileURL(join(root, 'cashfree/cashfree.operations.js'))));
    return { razorpay: rz, cashfree: cf };
  } catch (e) {
    throw new Refusal(`the shipped connector build could not be loaded (${e?.code ?? e?.name ?? 'error'}): run npm ci and npm run build -w @wb/server first`);
  }
}

export function parseArgs(argv) {
  const a = { provider: 'all', out: 'out/smoke' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--provider') a.provider = argv[++i];
    else if (argv[i] === '--out') a.out = argv[++i];
    else throw new Refusal(`unknown argument ${argv[i]}`);
  }
  if (!['razorpay', 'cashfree', 'all'].includes(a.provider)) throw new Refusal('--provider must be razorpay, cashfree or all');
  return a;
}

export async function main(argv, env = process.env, deps = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(`payments-smoke: ${e.message}`);
    return 2;
  }
  const providers = args.provider === 'all' ? ['razorpay', 'cashfree'] : [args.provider];
  const parked = new Set(deps.parked ?? PARKED_PROVIDERS);
  for (const provider of providers.filter((p) => parked.has(p))) {
    const now = new Date();
    const results = ASSUMPTION_IDS[provider].map((a) => skipped(a, PARKED));
    try {
      mkdirSync(args.out, { recursive: true });
      writeFileSync(reportPath(args.out, provider, now), `${JSON.stringify(buildReport(provider, results, now), null, 2)}\n`);
    } catch (e) {
      console.error(`payments-smoke: ${provider} report not written: ${describeError(e, env)}`);
    }
    console.log(`payments-smoke: ${provider} skipped (${PARKED})`);
    if (env.GITHUB_ACTIONS === 'true') console.log(`::notice title=payments-smoke::${provider} skipped (${PARKED})`);
  }
  const present = providers.filter((p) => !parked.has(p) && hasKeys(p, env));
  if (present.length === 0 && providers.every((p) => parked.has(p))) return 0;
  if (present.length === 0) {
    if (args.provider === 'all') {
      console.log('payments-smoke: skipped, no sandbox keys are set');
      return 0;
    }
    console.error(`payments-smoke: ${ENV_NAMES[args.provider].join(', ')} are required`);
    return 2;
  }
  let code = 0;
  try {
    const shipped = deps.shipped ?? (await loadShipped());
    for (const provider of providers) {
      if (parked.has(provider)) continue;
      if (!present.includes(provider)) {
        console.log(`payments-smoke: ${provider} skipped, no sandbox keys are set`);
        continue;
      }
      let http;
      if (provider === 'razorpay') {
        assertRazorpayKey(env.RAZORPAY_TEST_KEY_ID);
        const auth = Buffer.from(`${env.RAZORPAY_TEST_KEY_ID}:${env.RAZORPAY_TEST_KEY_SECRET}`).toString('base64');
        http = makeHttp({ base: RAZORPAY_BASE, headers: { authorization: `Basic ${auth}` }, fetchImpl: deps.fetchImpl });
      } else {
        const base = env.CASHFREE_TEST_API_BASE || CASHFREE_SANDBOX_BASE;
        assertCashfreeBase(base);
        http = makeHttp({ base, headers: { 'x-client-id': env.CASHFREE_TEST_APP_ID, 'x-client-secret': env.CASHFREE_TEST_SECRET, 'x-api-version': CASHFREE_API_VERSION }, fetchImpl: deps.fetchImpl });
      }
      const now = new Date();
      const sink = [];
      let results;
      try {
        results = provider === 'razorpay' ? await runRazorpay({ http, shipped, now, sink }) : await runCashfree({ http, shipped, terminal: env.CASHFREE_TEST_TERMINAL, now, sink });
      } catch (e) {
        if (e instanceof Refusal) throw e;
        // one provider failing must not lose its report or the other provider's run: what did not run is an `error` result
        const why = describeError(e, env);
        console.error(`payments-smoke: ${provider} failed: ${why}`);
        const done = new Set(sink.map((r) => r.assumption));
        results = [...sink, ...ASSUMPTION_IDS[provider].filter((a) => !done.has(a)).map((a) => errored(a, why))];
        code = 2;
      }
      const report = buildReport(provider, results, now);
      mkdirSync(args.out, { recursive: true });
      writeFileSync(reportPath(args.out, provider, now), `${JSON.stringify(report, null, 2)}\n`);
      for (const r of results) console.log(`${r.status.padEnd(9)} ${provider} ${r.assumption}${r.field ? ` (${r.field}: expected ${r.expected}, got ${r.got})` : ''}${r.reason ? ` - ${r.reason}` : ''}`);
      if (hasDrift(report) && code === 0) code = 1;
    }
  } catch (e) {
    if (e instanceof Refusal) {
      console.error(`payments-smoke: ${e.message}`);
      return 2;
    }
    console.error(`payments-smoke: failed: ${describeError(e, env)}`);
    return 2;
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(await main(process.argv.slice(2)));
}
