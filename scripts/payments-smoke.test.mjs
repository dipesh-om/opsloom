import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ASSUMPTION_IDS, Refusal, describeError, firstFrame, hasKeys, redact, unwrapModule, assertCashfreeBase, assertRazorpayKey, buildReport, checkTerminal, hasDrift, main, runCashfree, runRazorpay } from './payments-smoke.mjs';

const PAY = 'apps/server/src/modules/integrations/payments';
const SOURCES = {
  razorpay: [`${PAY}/razorpay/razorpay.operations.ts`, `${PAY}/razorpay/razorpay.webhook.ts`],
  cashfree: [`${PAY}/cashfree/cashfree.operations.ts`, `${PAY}/cashfree/cashfree.webhook.ts`, `${PAY}/cashfree/cashfree.terminals.service.ts`],
};

// stand-ins for the shipped connector functions (the real ones are read from apps/server/dist at run time)
const shipped = {
  razorpay: { createBody: (i, ref, exp) => ({ amount: i.amountMinor, reference_id: ref, expire_by: exp }), mapLinkStatus: (s) => (['created', 'paid', 'cancelled', 'expired', 'partially_paid'].includes(s) ? s : null) },
  cashfree: { orderBody: (r, t) => ({ order_id: r.providerReference, order_amount: 1, expiry: r.expiresAt.getTime(), terminal: { terminal_id: t.terminalRef, cf_terminal_id: t.cfTerminalId } }), qrBody: (o, t) => ({ cf_order_id: o, cf_terminal_id: t }), mapOrderStatus: (s) => (['ACTIVE', 'PAID', 'EXPIRED', 'TERMINATED'].includes(s) ? s : null), isDuplicateOrder: (res) => res.status === 409 },
};

const j = (status, json) => ({ status, json, text: JSON.stringify(json) });
function fakeRazorpay(over = {}) {
  const link = { id: 'plink_1', reference_id: null, status: 'created', amount: 100, amount_paid: 0, currency: 'INR', ...over.link };
  return async (method, path, { body, query } = {}) => {
    if (method === 'POST' && path === '/payment_links/') return j(200, { ...link, reference_id: body.reference_id });
    if (method === 'GET') return j(200, { payment_links: [{ ...link, reference_id: query.reference_id }] });
    if (path.endsWith('/notify_by/email')) return j(200, { success: true });
    if (path.endsWith('/cancel')) return j(200, { ...link, status: over.cancelStatus ?? 'cancelled' });
    return j(404, {});
  };
}
const byId = (r) => Object.fromEntries(r.map((x) => [x.assumption, x]));

describe('[testing] payments-smoke', () => {
  test('refuses a live Razorpay key', () => {
    assert.throws(() => assertRazorpayKey('rzp_live_abcdefghijkl'), Refusal);
    assert.throws(() => assertRazorpayKey('abcdefghijkl'), Refusal);
    assert.throws(() => assertRazorpayKey(''), Refusal);
    assert.doesNotThrow(() => assertRazorpayKey('rzp_test_abcdefghijkl'));
  });

  test('refuses a non-sandbox Cashfree base URL', () => {
    assert.throws(() => assertCashfreeBase('https://api.cashfree.com/pg'), Refusal);
    assert.throws(() => assertCashfreeBase('https://example.test/pg'), Refusal);
    assert.throws(() => assertCashfreeBase('http://sandbox.cashfree.com/pg'), Refusal);
    assert.throws(() => assertCashfreeBase('not a url'), Refusal);
    assert.doesNotThrow(() => assertCashfreeBase('https://sandbox.cashfree.com/pg'));
  });

  test('main refuses a live key before any request', async () => {
    let calls = 0;
    const code = await main(['--provider', 'razorpay'], { RAZORPAY_TEST_KEY_ID: 'rzp_live_abcdefghijkl', RAZORPAY_TEST_KEY_SECRET: 's' }, { shipped, fetchImpl: async () => { calls++; throw new Error('no'); } });
    assert.equal(code, 2);
    assert.equal(calls, 0);
  });

  test('without keys, all skips cleanly with exit 0 and an explicit provider exits 2', async () => {
    assert.equal(await main(['--provider', 'all'], {}, { shipped }), 0);
    assert.equal(await main(['--provider', 'cashfree'], {}, { shipped, parked: [] }), 2);
  });

  test('a clean fake provider confirms what it can observe and skips the rest with a reason', async () => {
    const r = byId(await runRazorpay({ http: fakeRazorpay(), shipped }));
    for (const a of ['A1', 'A2', 'A3']) assert.equal(r[a].status, 'confirmed', a);
    for (const a of ['A10', 'A11', 'A14']) assert.ok(r[a].status === 'skipped' && r[a].reason, a);
  });

  test('report marks only the drifted assumption as drift', async () => {
    const results = await runRazorpay({ http: fakeRazorpay({ cancelStatus: 'closed' }), shipped });
    const drifted = results.filter((x) => x.status === 'drift');
    assert.deepEqual(drifted.map((x) => x.assumption), ['A1']);
    assert.deepEqual([drifted[0].field, drifted[0].expected, drifted[0].got], ['status after cancel', 'cancelled', 'closed']);
    assert.ok(hasDrift(buildReport('razorpay', results)));
    assert.ok(!hasDrift(buildReport('razorpay', await runRazorpay({ http: fakeRazorpay(), shipped }))));
  });

  test('a link field of the wrong type drifts A3 only', async () => {
    const results = await runRazorpay({ http: fakeRazorpay({ link: { amount: '100' } }), shipped });
    assert.deepEqual(results.filter((x) => x.status === 'drift').map((x) => [x.assumption, x.field]), [['A3', 'amount']]);
  });

  const TERM = { cf_terminal_id: 'T1', terminal_id: 'ref-1', terminal_type: 'AGENT', terminal_status: 'ACTIVE', terminal_name: 'n', terminal_phone_no: '9000000000', terminal_email: 'e@example.test', terminal_vpa: 'v@bank' };
  // a fake Cashfree: refuses an order that expires in under 15 minutes, answers 409 for a repeated order id
  function fakeCashfree({ term = TERM, dupStatus = 409, minExpiryMinutes = 15, sent = [] } = {}) {
    const seen = new Set();
    return async (m, p, o) => {
      if (m === 'POST' && p === '/orders') {
        sent.push(o.body);
        if (seen.has(o.body.order_id)) return j(dupStatus, { code: 'order_already_exists' });
        if (o.body.expiry < Date.now() + minExpiryMinutes * 60 * 1000) return j(422, { code: 'order_expiry_time_invalid' });
        seen.add(o.body.order_id);
        return j(200, { cf_order_id: 77, order_status: 'ACTIVE' });
      }
      if (p.startsWith('/terminal/transactions')) return j(200, { payment_url: 'upi://pay?x=1' });
      if (p.endsWith('/payments')) return j(200, []);
      if (p.startsWith('/terminal/')) return j(200, term);
      if (m === 'PATCH') return j(200, { order_status: 'TERMINATED' });
      return j(200, { order_status: 'ACTIVE' });
    };
  }

  test('an unsimulatable step is skipped with its reason, never confirmed', async () => {
    const r = byId(await runCashfree({ http: fakeCashfree(), shipped, terminal: 'T1' }));
    assert.equal(r['A-PG2-1'].status, 'skipped');
    assert.match(r['A-PG2-1'].reason, /cannot simulate/);
    for (const a of ['A4', 'A5', 'A6', 'A16', 'A17']) assert.equal(r[a].status, 'confirmed', a);
    for (const a of ['A7', 'A8', 'A9', 'A11', 'A12', 'A13', 'A15']) assert.equal(r[a].status, 'skipped', a);
  });

  test('the order body names the terminal by the id the lookup returned', async () => {
    const sent = [];
    await runCashfree({ http: fakeCashfree({ sent }), shipped, terminal: 'T1' });
    assert.ok(sent.length >= 2);
    for (const b of sent) assert.deepEqual([b.terminal.terminal_id, b.terminal.cf_terminal_id], ['ref-1', 'T1']);
  });

  test('a duplicate order answered with 422 drifts A17', async () => {
    const results = await runCashfree({ http: fakeCashfree({ dupStatus: 422 }), shipped, terminal: 'T1' });
    assert.deepEqual(results.filter((x) => x.status === 'drift').map((x) => x.assumption), ['A17']);
  });

  test('A17 drifts when a 14 minute order is accepted (the minimum is lower than assumed)', async () => {
    const results = await runCashfree({ http: fakeCashfree({ minExpiryMinutes: 5 }), shipped, terminal: 'T1' });
    const d = results.filter((x) => x.status === 'drift');
    assert.deepEqual(d.map((x) => x.assumption), ['A17']);
    assert.match(d[0].field, /minimum order expiry/);
  });

  test('A4 checks all eight terminal field names', () => {
    const ok = (json) => checkTerminal({ status: 200, json }, 'T1');
    assert.equal(ok(TERM).status, 'confirmed');
    for (const f of ['cf_terminal_id', 'terminal_id', 'terminal_type', 'terminal_status']) {
      const { [f]: _gone, ...rest } = TERM;
      const r = ok(rest);
      assert.deepEqual([r.status, r.field], ['drift', f]);
    }
    for (const f of ['terminal_name', 'terminal_phone_no', 'terminal_email', 'terminal_vpa']) {
      const { [f]: _gone, ...rest } = TERM;
      const r = ok(rest);
      assert.equal(r.status, 'skipped', f);
      assert.match(r.reason, new RegExp(f));
      assert.equal(ok({ ...TERM, [f]: 5 }).status, 'drift');
    }
    assert.equal(ok({ ...TERM, cf_terminal_id: 'T2' }).status, 'drift');
    assert.equal(checkTerminal({ status: 404, json: null }, 'T1').status, 'drift');
  });

  test('every assumption id in the connector sources has a check', () => {
    for (const [provider, files] of Object.entries(SOURCES)) {
      const ids = new Set();
      for (const f of files) {
        for (const line of readFileSync(f, 'utf8').split('\n')) {
          const c = line.indexOf('//') >= 0 ? line.slice(line.indexOf('//')) : /^\s*\*/.test(line) ? line : '';
          for (const m of c.matchAll(/\bA(?:-PG2-)?\d+\b/g)) ids.add(m[0]);
        }
      }
      assert.ok(ids.size > 0, provider);
      for (const id of ids) assert.ok(ASSUMPTION_IDS[provider].includes(id), `${provider}: ${id} has no check`);
    }
  });

  test('every id in the registry is answered by a run', async () => {
    const rz = (await runRazorpay({ http: fakeRazorpay(), shipped })).map((x) => x.assumption).sort();
    assert.deepEqual(rz, [...ASSUMPTION_IDS.razorpay].sort());
  });

  test('main writes the report file and exits 1 on drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pay-smoke-'));
    const fetchImpl = async (url, init) => {
      const path = new URL(url).pathname.replace('/v1', '');
      const body = init.body ? JSON.parse(init.body) : {};
      const link = { id: 'plink_1', reference_id: body.reference_id ?? 'x', status: 'created', amount: 100, amount_paid: 0, currency: 'INR' };
      const send = (o) => ({ status: 200, text: async () => JSON.stringify(o) });
      if (init.method === 'POST' && path === '/payment_links/') return send(link);
      if (init.method === 'GET') return send({ payment_links: [{ ...link, reference_id: new URL(url).searchParams.get('reference_id') }] });
      if (path.endsWith('/cancel')) return send({ ...link, status: 'closed' });
      return send({ success: true });
    };
    const code = await main(['--provider', 'razorpay', '--out', dir], { RAZORPAY_TEST_KEY_ID: 'rzp_test_abcdefghijkl', RAZORPAY_TEST_KEY_SECRET: 's' }, { shipped, fetchImpl });
    assert.equal(code, 1);
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^payments-razorpay-\d{4}-\d{2}-\d{2}\.json$/);
    const rep = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
    assert.equal(rep.provider, 'razorpay');
    assert.ok(Array.isArray(rep.results));
    assert.ok(!JSON.stringify(rep).includes('rzp_test_'));
  });

  test('a parked provider is reported skipped (parked), never run, and never fails, with or without keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pay-smoke-'));
    let calls = 0;
    const fetchImpl = async () => { calls++; throw new Error('a parked provider sends nothing'); };
    const keys = { CASHFREE_TEST_APP_ID: 'cf-app-id', CASHFREE_TEST_SECRET: 'cf-secret' };
    for (const [argv, env] of [[['--provider', 'cashfree'], {}], [['--provider', 'cashfree'], keys], [['--provider', 'all'], keys], [['--provider', 'all'], {}]]) {
      assert.equal(await main([...argv, '--out', dir], env, { shipped, fetchImpl }), 0, JSON.stringify(argv));
    }
    assert.equal(calls, 0);
    const file = readdirSync(dir).find((f) => f.startsWith('payments-cashfree-'));
    const report = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    assert.deepEqual([...new Set(report.results.map((r) => r.status))], ['skipped']);
    assert.ok(report.results.every((r) => r.reason === 'parked (H-PAY-10)'));
    assert.deepEqual(report.results.map((r) => r.assumption).sort(), [...ASSUMPTION_IDS.cashfree].sort());
  });

  test('parking Cashfree leaves Razorpay running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pay-smoke-'));
    const rz = { RAZORPAY_TEST_KEY_ID: 'rzp_test_abcdefgh', RAZORPAY_TEST_KEY_SECRET: 'rz-secret' };
    let calls = 0;
    const fetchImpl = async () => { calls++; return { status: 500, text: async () => '{}', headers: new Map() }; };
    const code = await main(['--provider', 'all', '--out', dir], { ...rz, CASHFREE_TEST_APP_ID: 'a', CASHFREE_TEST_SECRET: 'b' }, { shipped, fetchImpl });
    assert.equal(code, 1, 'a razorpay failure still fails the run');
    assert.ok(calls > 0, 'razorpay was called');
    assert.ok(readdirSync(dir).some((f) => f.startsWith('payments-razorpay-')));
  });

  test('a parked provider is announced as a CI notice only on GitHub Actions', async () => {
    const lines = [];
    const log = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try {
      for (const env of [{}, { GITHUB_ACTIONS: 'true' }]) {
        await main(['--provider', 'cashfree', '--out', mkdtempSync(join(tmpdir(), 'pay-smoke-'))], env, { shipped });
      }
    } finally {
      console.log = log;
    }
    assert.deepEqual(lines.filter((l) => l.startsWith('::notice')), ['::notice title=payments-smoke::cashfree skipped (parked (H-PAY-10))']);
  });

  test('cashfree runs without terminal and skips only terminal assumptions', async () => {
    const sent = [];
    const hit = [];
    for (const terminal of [undefined, '']) {
      // a fresh fake per iteration: it answers 409 for an order id it has seen, and the id derives from the clock
      const http = fakeCashfree({ sent });
      const spy = async (m, p, o) => { hit.push(p); return http(m, p, o); };
      sent.length = 0;
      hit.length = 0;
      const r = byId(await runCashfree({ http: spy, shipped, terminal }));
      for (const a of ['A4', 'A6']) assert.deepEqual([r[a].status, r[a].reason], ['skipped', 'no CASHFREE_TEST_TERMINAL'], a);
      for (const a of ['A5', 'A16', 'A17']) assert.equal(r[a].status, 'confirmed', a);
      assert.ok(Object.values(r).every((x) => x.status !== 'drift' && x.status !== 'error'));
      assert.deepEqual(Object.keys(r).sort(), [...ASSUMPTION_IDS.cashfree].sort());
      assert.ok(sent.length >= 2 && sent.every((b) => !('terminal' in b)), 'plain orders carry no terminal block');
      assert.ok(!hit.some((p) => p.startsWith('/terminal')), 'no terminal request is made');
    }
  });

  test('the terminal is optional for the key check', () => {
    assert.ok(hasKeys('cashfree', { CASHFREE_TEST_APP_ID: 'a', CASHFREE_TEST_SECRET: 'b' }));
    assert.ok(!hasKeys('cashfree', { CASHFREE_TEST_APP_ID: 'a', CASHFREE_TEST_TERMINAL: 't' }));
  });

  test('a default-only module namespace (compiled CJS under ESM import) is unwrapped', () => {
    const fn = () => 1;
    const u = unwrapModule({ __esModule: true, default: { orderBody: fn } });
    assert.equal(u.orderBody, fn);
    assert.equal(unwrapModule({ a: fn }).a, fn);
  });

  test('a response of an unexpected shape is a drift, not a crash', async () => {
    const http = async (m, p, o) => (m === 'POST' ? j(200, null) : fakeRazorpay()(m, p, o));
    const results = await runRazorpay({ http, shipped });
    assert.ok(results.some((x) => x.status === 'drift'));
    const cf = fakeCashfree();
    const results2 = await runCashfree({ http: async (m, p, o) => (m === 'POST' && p === '/orders' ? j(200, 'oops') : cf(m, p, o)), shipped, terminal: 'T1' });
    assert.ok(!results2.some((x) => x.status === 'error'));
  });

  test('unexpected error prints redacted message and frame, never a key value', async () => {
    const env = { RAZORPAY_TEST_KEY_ID: 'rzp_test_FAKEID123456', RAZORPAY_TEST_KEY_SECRET: 'fakesecretvalue99' };
    const b64 = Buffer.from(`${env.RAZORPAY_TEST_KEY_ID}:${env.RAZORPAY_TEST_KEY_SECRET}`).toString('base64');
    const err = new TypeError(`bad ${env.RAZORPAY_TEST_KEY_ID} and ${env.RAZORPAY_TEST_KEY_SECRET} and Basic ${b64}`);
    err.stack = `TypeError: x\n    at f (file:///repo/node_modules/x.js:1:1)\n    at runRazorpay (file:///repo/scripts/payments-smoke.mjs:123:45)`.replaceAll('\\n', '\n');
    assert.equal(firstFrame(err), 'scripts/payments-smoke.mjs:123');
    const line = describeError(err, env);
    for (const v of [env.RAZORPAY_TEST_KEY_ID, env.RAZORPAY_TEST_KEY_SECRET, b64]) assert.ok(!line.includes(v));
    assert.match(line, /^TypeError: bad \*\*\* and \*\*\* and Basic \*\*\* at scripts\/payments-smoke\.mjs:123$/);
    assert.equal(redact('k=zzz', { RAZORPAY_TEST_KEY_ID: 'zzz' }), 'k=***');

    // end to end: the thrown error is printed redacted, the other provider still runs and the report is written with error results
    const dir = mkdtempSync(join(tmpdir(), 'pay-smoke-'));
    const boom = { ...shipped, razorpay: { ...shipped.razorpay, createBody: () => { throw new TypeError(`cannot read ${env.RAZORPAY_TEST_KEY_SECRET}`); } } };
    const lines = [];
    const orig = console.error;
    console.error = (...a) => lines.push(a.join(' '));
    let code;
    try {
      code = await main(['--provider', 'razorpay', '--out', dir], env, { shipped: boom, fetchImpl: async () => ({ status: 200, text: async () => '{}' }) });
    } finally {
      console.error = orig;
    }
    assert.equal(code, 2);
    const printed = lines.join('\n');
    assert.match(printed, /razorpay failed: TypeError: cannot read \*\*\*/);
    assert.ok(!printed.includes(env.RAZORPAY_TEST_KEY_SECRET));
    const files = readdirSync(dir);
    assert.equal(files.length, 1, 'the report is written although the provider failed');
    const raw = readFileSync(join(dir, files[0]), 'utf8');
    assert.ok(!raw.includes(env.RAZORPAY_TEST_KEY_SECRET));
    const rep = JSON.parse(raw);
    assert.deepEqual(rep.results.map((x) => x.assumption).sort(), [...ASSUMPTION_IDS.razorpay].sort());
    assert.ok(rep.results.some((x) => x.status === 'error'));
  });

  test('redaction covers raw, URI-special, base64 and optional values, and ignores empty ones', () => {
    const env = { RAZORPAY_TEST_KEY_ID: 'rzp_test_AbC', RAZORPAY_TEST_KEY_SECRET: 'p@ss/w:rd+1', CASHFREE_TEST_TERMINAL: 'TERM-77', CASHFREE_TEST_APP_ID: '', CASHFREE_TEST_SECRET: 'cs' };
    const secret = env.RAZORPAY_TEST_KEY_SECRET;
    for (const v of [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64'), env.CASHFREE_TEST_TERMINAL, Buffer.from(env.CASHFREE_TEST_TERMINAL).toString('base64')]) {
      assert.equal(redact(`x ${v} y`, env), 'x *** y', v);
    }
    assert.equal(redact('plain text', env), 'plain text', 'an empty env var redacts nothing (not every gap)');
  });

  test('a secret straddling the 300 character cut is redacted, not half printed', () => {
    const env = { RAZORPAY_TEST_KEY_SECRET: 'FAKESECRETVALUE0123' };
    const err = new Error(`${'a'.repeat(292)}${env.RAZORPAY_TEST_KEY_SECRET} tail`);
    const line = describeError(err, env);
    assert.ok(!line.includes('FAKESE'), line);
    assert.ok(line.includes('***'));
  });

  test('exit code: an error outranks drift, in either order, and the top-level error path is redacted', async () => {
    const env = { RAZORPAY_TEST_KEY_ID: 'rzp_test_abcdefghijkl', RAZORPAY_TEST_KEY_SECRET: 'fakesec1', CASHFREE_TEST_APP_ID: 'app1', CASHFREE_TEST_SECRET: 'cfsec1' };
    const quiet = async (fn) => {
      const o = [console.log, console.error];
      console.log = () => {};
      console.error = () => {};
      try { return await fn(); } finally { [console.log, console.error] = o; }
    };
    const dir = () => mkdtempSync(join(tmpdir(), 'pay-smoke-'));
    const rzDrift = { ...shipped, razorpay: { ...shipped.razorpay, mapLinkStatus: () => null } };
    const send = (o) => ({ status: 200, text: async () => JSON.stringify(o) });
    const fetchImpl = async (url, init) => {
      const u = new URL(url);
      if (u.hostname === 'sandbox.cashfree.com') return send({});
      const body = init.body ? JSON.parse(init.body) : {};
      const link = { id: 'p', reference_id: body.reference_id ?? u.searchParams.get('reference_id'), status: 'created', amount: 100, amount_paid: 0, currency: 'INR' };
      if (init.method === 'GET') return send({ payment_links: [link] });
      return send(link);
    };
    // razorpay drifts, cashfree throws in the shipped function: the error wins
    const cfBoom = { ...rzDrift, cashfree: { ...shipped.cashfree, orderBody: () => { throw new TypeError('boom'); } } };
    assert.equal(await quiet(() => main(['--out', dir()], env, { shipped: cfBoom, fetchImpl, parked: [] })), 2);
    // drift alone is 1
    assert.equal(await quiet(() => main(['--provider', 'razorpay', '--out', dir()], env, { shipped: rzDrift, fetchImpl })), 1);
    // a throw outside the per-provider guard prints redacted and exits 2
    const lines = [];
    const orig = console.error;
    console.error = (...a) => lines.push(a.join(' '));
    let code;
    try {
      let thrown = false;
      const bad = { ...env, get CASHFREE_TEST_API_BASE() { if (thrown) return undefined; thrown = true; throw new TypeError(`no base for ${env.CASHFREE_TEST_SECRET}`); } };
      code = await main(['--provider', 'cashfree', '--out', dir()], bad, { shipped, fetchImpl, parked: [] });
    } finally {
      console.error = orig;
    }
    assert.equal(code, 2);
    assert.match(lines.join('\n'), /payments-smoke: failed: TypeError: no base for \*\*\*/);
    assert.ok(!lines.join('\n').includes('cfsec1'));
  });

  test('the nightly workflow runs only when the secrets exist and otherwise skips with exit 0', () => {
    const y = readFileSync('.github/workflows/payments-smoke.yml', 'utf8');
    assert.match(y, /schedule:/);
    assert.match(y, /workflow_dispatch:/);
    for (const n of ['RAZORPAY_TEST_KEY_ID', 'RAZORPAY_TEST_KEY_SECRET', 'CASHFREE_TEST_APP_ID', 'CASHFREE_TEST_SECRET', 'CASHFREE_TEST_TERMINAL']) assert.match(y, new RegExp(`secrets\\.${n}`));
    assert.match(y, /"\$CASHFREE_TEST_SECRET" \] ; \}|"\$CASHFREE_TEST_SECRET" \]; \}/);
    assert.doesNotMatch(y.split('echo "present=true"')[0].split('run: |')[1], /-n "\$CASHFREE_TEST_TERMINAL"/, 'the terminal is optional');
    assert.match(y, /payments smoke skipped: no sandbox secrets/);
    assert.match(y, /exit 0/);
    assert.doesNotMatch(y.split('steps:')[0], /secrets\./, 'no secret at job level');
    assert.doesNotMatch(y, /rzp_(live|test)_[A-Za-z0-9]/);
  });
});
