import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, test } from 'node:test';
import { openTarget, TargetError, TargetRefused, type BulkRow, type BulkRunItem } from './target.ts';

const KEY = 'aaa.bbb.ccc-fictional-key';
const WS = '11111111-1111-4111-8111-111111111111';
const TABLE = '22222222-2222-4222-8222-222222222222';
const BATCH = '33333333-3333-4333-8333-333333333333';
const BASE = `/v1/workspaces/${WS}/migration`;

interface Seen {
  method: string;
  path: string;
  auth: string | undefined;
  body: unknown;
}
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

/** An in-process stand-in for the platform: records every request and answers from `handle`. */
class FakeServer {
  readonly seen: Seen[] = [];
  role: string | undefined = 'staging';
  /** replaces the deployment answer entirely */
  deployment: (() => Reply) | undefined;
  handle: (req: Seen, n: number) => Reply = () => ({ status: 200, body: {} });
  #server: Server | undefined;
  #calls = new Map<string, number>();

  async start(): Promise<string> {
    this.#calls.clear();
    this.#server = createServer((req, res) => void this.#serve(req, res));
    await new Promise<void>((ok) => this.#server!.listen(0, '127.0.0.1', ok));
    return `http://127.0.0.1:${(this.#server!.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((ok) => (this.#server ? this.#server.close(() => ok()) : ok()));
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const seen: Seen = { method: req.method ?? '', path: req.url ?? '', auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined };
    this.seen.push(seen);
    let reply: Reply;
    if (seen.path === '/v1/platform/deployment') reply = this.deployment ? this.deployment() : this.role === undefined ? { status: 500 } : { status: 200, body: { role: this.role } };
    else {
      const n = (this.#calls.get(seen.path) ?? 0) + 1;
      this.#calls.set(seen.path, n);
      reply = this.handle(seen, n);
    }
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    res.end(reply.body === undefined ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
  }
}

const rows = (n: number, from = 0): BulkRow[] => Array.from({ length: n }, (_, i) => ({ id: `row-${from + i}`, values: { name: `Item ${from + i}` } }));
const items = (n: number): BulkRunItem[] => Array.from({ length: n }, (_, i) => ({ rowId: `row-${i}`, workflowId: 'wf', stateKey: 'open', startedAt: '2026-01-01T00:00:00Z' }));
const okRows = (b: unknown): Reply => {
  const sent = (b as { rows: BulkRow[] }).rows;
  return { status: 200, body: { results: sent.map((r) => ({ id: r.id, status: 'inserted' })), inserted: sent.length, updated: 0, unchanged: 0, refused: 0 } };
};

describe('[platform] migrate-kit target client', () => {
  const fake = new FakeServer();
  let url = '';
  const sleeps: number[] = [];
  const sleep = (ms: number): Promise<void> => (sleeps.push(ms), Promise.resolve()); // no real waiting: the tests do not depend on wall-clock speed
  const open = () => openTarget({ url, apiKey: KEY, workspaceId: WS, sleep });

  afterEach(async () => {
    await fake.stop();
    fake.seen.length = 0;
    fake.role = 'staging';
    fake.deployment = undefined;
    fake.handle = () => ({ status: 200, body: {} });
    sleeps.length = 0;
  });
  const boot = async (): Promise<void> => {
    url = await fake.start();
  };

  test('refuses_production_and_dev_targets', async () => {
    await boot();
    for (const role of ['production', 'dev', 'Staging', '', undefined]) {
      fake.role = role;
      fake.seen.length = 0;
      await assert.rejects(open(), (e: unknown) => e instanceof TargetRefused && /not a staging deployment/.test(e.message), `role ${String(role)}`);
      // the guard runs before anything else: one unauthenticated read of the role, and the key is never sent
      assert.deepEqual(fake.seen.map((s) => [s.method, s.path, s.auth]), [['GET', '/v1/platform/deployment', undefined]], `role ${String(role)}`);
    }
    fake.role = 'staging';
    await open();
  });

  test('refuses_a_target_that_does_not_answer_the_role_question', async () => {
    await boot();
    fake.role = undefined; // the endpoint answers 500
    await assert.rejects(open(), TargetRefused);
    await fake.stop();
    await assert.rejects(openTarget({ url, apiKey: KEY, workspaceId: WS, sleep }), TargetRefused); // nothing is listening
  });

  test('chunks_to_5000', async () => {
    await boot();
    fake.handle = (req) => okRows(req.body);
    const t = await open();
    const out = await t.bulkRows(BATCH, rows(12001));
    const posts = fake.seen.filter((s) => s.path === `${BASE}/batches/${BATCH}/rows/bulk`);
    assert.deepEqual(posts.map((p) => (p.body as { rows: unknown[] }).rows.length), [5000, 5000, 2001]);
    assert.ok(posts.every((p) => p.auth === `Bearer ${KEY}`));
    assert.equal(out.inserted, 12001);
    assert.equal(out.results.length, 12001);
    assert.deepEqual(out.results.map((r) => r.id).slice(4998, 5002), ['row-4998', 'row-4999', 'row-5000', 'row-5001']); // request order survives the chunks

    fake.seen.length = 0;
    fake.handle = (req) => {
      const sent = (req.body as { items: BulkRunItem[] }).items;
      return { status: 200, body: { results: sent.map((i) => ({ rowId: i.rowId, status: 'adopted' })), adopted: sent.length, moved: 0, unchanged: 0, refused: 0 } };
    };
    const runs = await t.bulkRuns(BATCH, items(10001), { timerPolicy: 'from_original_start' });
    const rposts = fake.seen.filter((s) => s.path === `${BASE}/batches/${BATCH}/runs/bulk`);
    assert.deepEqual(rposts.map((p) => (p.body as { items: unknown[] }).items.length), [5000, 5000, 1]);
    assert.equal((rposts[0]!.body as { timerPolicy: string }).timerPolicy, 'from_original_start');
    assert.equal(runs.adopted, 10001);
  });

  test('bulk_runs_counts_moved_across_chunks', async () => {
    await boot();
    fake.handle = (req) => {
      const sent = (req.body as { items: BulkRunItem[] }).items;
      return { status: 200, body: { results: sent.map((i, k) => ({ rowId: i.rowId, status: k % 2 === 0 ? 'moved' : 'adopted' })), adopted: Math.floor(sent.length / 2), moved: Math.ceil(sent.length / 2), unchanged: 0, refused: 0 } };
    };
    const t = await open();
    const runs = await t.bulkRuns(BATCH, items(5001));
    assert.deepEqual([runs.adopted, runs.moved, runs.unchanged, runs.refused], [2500, 2501, 0, 0]);
    assert.equal(runs.results.length, 5001);
  });

  test('history_and_ledger_chunk_to_500', async () => {
    await boot();
    fake.handle = () => ({ status: 200, body: { inserted: 1, unchanged: 0 } });
    const t = await open();
    const entry = (k: number) => ({ key: `e${k}`, at: '2026-01-01T00:00:00Z', toStateKey: 's' });
    const h = await t.history(BATCH, { runs: [{ workflowId: 'wf', rowId: 'r1', entries: Array.from({ length: 1100 }, (_, k) => entry(k)) }] });
    const hposts = fake.seen.filter((s) => s.path.endsWith('/history'));
    assert.deepEqual(hposts.map((p) => (p.body as { runs: { entries: unknown[] }[] }).runs[0]!.entries.length), [500, 500, 100]);
    assert.equal(h.inserted, 3);
    const line = { account: 'cash', bucket: 'main', amountMinor: '100' };
    await t.ledger(BATCH, Array.from({ length: 501 }, (_, k) => ({ key: `l${k}`, effectiveAt: '2026-01-01T00:00:00Z', lines: [line, line] })));
    assert.deepEqual(fake.seen.filter((s) => s.path.endsWith('/ledger')).map((p) => (p.body as { entries: unknown[] }).entries.length), [500, 1]);
  });

  test('retries_429_then_succeeds', async () => {
    await boot();
    fake.handle = (req, n) => (n <= 2 ? { status: 429, headers: n === 2 ? { 'retry-after': '3' } : {} } : okRows(req.body));
    const t = await open();
    const out = await t.bulkRows(BATCH, rows(3));
    assert.equal(out.inserted, 3);
    assert.equal(fake.seen.filter((s) => s.path.endsWith('/rows/bulk')).length, 3);
    assert.equal(sleeps.length, 2);
    assert.equal(sleeps[1], 3000); // Retry-After wins over the backoff
    assert.ok(sleeps[0]! > 0 && sleeps[0]! <= 1000);
    // a 5xx is retried the same way; a 4xx other than 429 is not
    fake.seen.length = 0;
    fake.handle = (req, n) => (n === 1 ? { status: 503 } : okRows(req.body));
    await t.bulkRows('b-5xx', rows(1));
    assert.equal(fake.seen.filter((s) => s.path.includes('b-5xx')).length, 2);
    fake.handle = () => ({ status: 409, body: { code: 'conflict' } });
    await assert.rejects(t.bulkRows('b-409', rows(1)), (e: unknown) => e instanceof TargetError && e.status === 409);
    assert.equal(fake.seen.filter((s) => s.path.includes('b-409')).length, 1);
  });

  test('gives_up_after_5_tries_with_clear_error', async () => {
    await boot();
    fake.handle = () => ({ status: 503, body: { message: 'Fictional Person <fictional@example.test> is the secret value' } });
    const t = await open();
    await assert.rejects(t.bulkRows(BATCH, rows(2)), (e: unknown) => {
      assert.ok(e instanceof TargetError);
      assert.equal(e.status, 503);
      assert.equal(e.tries, 5);
      assert.match(e.message, /POST .*\/rows\/bulk/);
      assert.match(e.message, /503/);
      assert.match(e.message, /5 tries/);
      // neither a response body (it may hold values) nor the key reaches the message
      assert.doesNotMatch(e.message, /Fictional|secret|aaa\.bbb/);
      return true;
    });
    assert.equal(fake.seen.filter((s) => s.path.endsWith('/rows/bulk')).length, 5);
    assert.equal(sleeps.length, 4);
    assert.ok(sleeps.every((ms, i) => i === 0 || ms >= sleeps[i - 1]!)); // the backoff only grows
  });

  test('retries_a_dropped_connection_too', async () => {
    await boot();
    let calls = 0;
    const real = globalThis.fetch;
    const flaky: typeof fetch = (input, init) => (String(input).includes('/rows/bulk') && ++calls < 3 ? Promise.reject(new TypeError('fetch failed')) : real(input, init));
    fake.handle = (req) => okRows(req.body);
    const t = await openTarget({ url, apiKey: KEY, workspaceId: WS, sleep, fetch: flaky });
    assert.equal((await t.bulkRows(BATCH, rows(1))).inserted, 1);
    assert.equal(calls, 3);
  });

  test('surfaces_refused_rows_per_item', async () => {
    await boot();
    fake.handle = (req) => {
      const sent = (req.body as { rows: BulkRow[] }).rows;
      const results = sent.map((r) => (r.id.endsWith('7') ? { id: r.id, status: 'refused', reason: 'user_modified' } : { id: r.id, status: 'inserted' }));
      const refused = results.filter((r) => r.status === 'refused').length;
      return { status: 200, body: { results, inserted: sent.length - refused, updated: 0, unchanged: 0, refused } };
    };
    const t = await open();
    const out = await t.bulkRows(BATCH, rows(5005));
    // rows 0..5004 are sent in two chunks; the ids ending in 7 (500 of them) are refused, and the good ones are still reported
    assert.equal(out.refused, 500);
    assert.equal(out.inserted, 4505);
    const refused = out.results.filter((r) => r.status === 'refused');
    assert.equal(refused.length, 500);
    assert.ok(refused.every((r) => r.reason === 'user_modified' && r.id.endsWith('7')));
    assert.ok(refused.some((r) => r.id === 'row-4997'));
    assert.equal(out.results.length, 5005);
  });

  test('a_reply_that_does_not_match_the_request_is_an_error', async () => {
    await boot();
    fake.handle = () => ({ status: 200, body: { results: [], inserted: 0, updated: 0, unchanged: 0, refused: 0 } });
    const t = await open();
    await assert.rejects(t.bulkRows(BATCH, rows(3)), (e: unknown) => e instanceof TargetError && /3 rows/.test(e.message));
  });

  test('opens_and_closes_batches_and_windows', async () => {
    await boot();
    fake.handle = (req) => {
      if (req.path.endsWith('/window')) return { status: 201, body: { id: 'w1', openedAt: 't0', expiresAt: 't1' } };
      if (req.path.endsWith('/close')) return { status: 200, body: { id: BATCH, status: 'closed' } };
      return { status: 201, body: { id: BATCH, status: 'open' } };
    };
    const t = await openTarget({ url, apiKey: KEY, workspaceId: WS, sleep, sessionToken: 'sess.sess.sess' });
    await t.openWindow(24);
    const a = await t.openBatch('rows', TABLE, 'legacy-a');
    const b = await t.openBatch('rows', TABLE, 'legacy-a'); // the same call again names the same batch: a resumed run reopens it
    await t.openBatch('ledger', undefined, 'legacy-a');
    await t.closeBatch(BATCH);
    const [w, o1, o2, o3, c] = fake.seen.filter((s) => s.path !== '/v1/platform/deployment');
    assert.equal(w!.path, `${BASE}/window`);
    assert.deepEqual(w!.body, { hours: 24 });
    assert.equal(w!.auth, 'Bearer sess.sess.sess'); // the window is an owner action: an API key cannot open it
    assert.equal(o1!.auth, `Bearer ${KEY}`);
    assert.deepEqual(o1!.body, o2!.body);
    assert.equal((o1!.body as { key: string }).key.length > 0, true);
    assert.deepEqual(o1!.body, { key: (o1!.body as { key: string }).key, kind: 'rows', tableId: TABLE, source: 'legacy-a' });
    assert.equal('tableId' in (o3!.body as object), false);
    assert.equal(c!.path, `${BASE}/batches/${BATCH}/close`);
    assert.equal(a.id, b.id);
  });

  test('a_redirect_never_makes_a_target_look_like_staging', async () => {
    await boot();
    const decoy = new FakeServer(); // says "staging" and would happily take the key
    const decoyUrl = await decoy.start();
    try {
      fake.deployment = () => ({ status: 307, headers: { location: `${decoyUrl}/v1/platform/deployment` } });
      await assert.rejects(open(), TargetRefused);
      assert.equal(decoy.seen.length, 0); // the redirect was not followed
      // a non-200 or odd answer that still carries the word is refused too
      for (const reply of [{ status: 500, body: { role: 'staging' } }, { status: 201, body: { role: 'staging' } }, { status: 200, body: '<html>' }, { status: 200, body: [{ role: 'staging' }] }, { status: 200, body: 'null' }]) {
        fake.deployment = () => reply;
        await assert.rejects(open(), TargetRefused, JSON.stringify(reply));
      }
      // import calls do not follow redirects either: the key stays on the original host
      fake.deployment = undefined;
      fake.handle = () => ({ status: 307, headers: { location: `${decoyUrl}${BASE}/batches/${BATCH}/rows/bulk` } });
      const t = await open();
      await assert.rejects(t.bulkRows(BATCH, rows(1)), (e: unknown) => e instanceof TargetError && e.status === 307 && e.tries === 1);
      assert.equal(decoy.seen.length, 0);
    } finally {
      await decoy.stop();
    }
  });

  test('role_must_be_exactly_staging_and_is_not_echoed_unsafely', async () => {
    await boot();
    for (const role of ['staging ', ' staging', 'STAGING', 'staging\n']) {
      fake.role = role;
      await assert.rejects(open(), TargetRefused, JSON.stringify(role));
    }
    fake.role = 'Fictional Person <fictional@example.test>';
    await assert.rejects(open(), (e: unknown) => e instanceof TargetRefused && !/Fictional|example\.test/.test(e.message));
    fake.role = 'production';
    await assert.rejects(open(), (e: unknown) => e instanceof TargetRefused && /production/.test(e.message));
  });

  test('url_rules_and_trailing_slash', async () => {
    await boot();
    await openTarget({ url: `${url}///`, apiKey: KEY, workspaceId: WS, sleep }); // trailing slashes are fine
    assert.ok(fake.seen.every((s) => s.path === '/v1/platform/deployment'));
    const bad = ['http://staging.example.test', 'ftp://example.test', 'https://user:pw@example.test', 'https://example.test/?a=1', 'https://example.test/#x', 'not a url', ''];
    let called = 0;
    const never: typeof fetch = () => (called++, Promise.reject(new Error('unreachable')));
    for (const u of bad) await assert.rejects(openTarget({ url: u, apiKey: KEY, workspaceId: WS, sleep, fetch: never }), TargetRefused, u);
    assert.equal(called, 0); // a bad url is refused before any request
    // https to a real host passes the url rules (the fake answers for it)
    let asked = '';
    const f: typeof fetch = (input) => ((asked = String(input)), Promise.resolve(new Response(JSON.stringify({ role: 'staging' }), { status: 200 })));
    await openTarget({ url: 'https://staging.example.test/', apiKey: KEY, workspaceId: WS, sleep, fetch: f });
    assert.equal(asked, 'https://staging.example.test/v1/platform/deployment');
  });

  test('path_segments_are_encoded', async () => {
    await boot();
    fake.handle = () => ({ status: 200, body: { id: 'x' } });
    const t = await open();
    await t.closeBatch('../../v1/other?x=1#y');
    const p = fake.seen.at(-1)!.path;
    assert.equal(p, `${BASE}/batches/..%2F..%2Fv1%2Fother%3Fx%3D1%23y/close`);
    const odd = await openTarget({ url, apiKey: KEY, workspaceId: '../x', sleep });
    await odd.closeBatch(BATCH);
    assert.equal(fake.seen.at(-1)!.path, `/v1/workspaces/..%2Fx/migration/batches/${BATCH}/close`);
  });

  test('error_codes_come_from_details_and_a_retryable_409_is_retried', async () => {
    await boot();
    fake.handle = (req, n) => (n === 1 ? { status: 409, body: { code: 'conflict', message: 'busy', details: { reason: 'batch_busy', retryable: true } } } : okRows(req.body));
    const t = await open();
    assert.equal((await t.bulkRows(BATCH, rows(1))).inserted, 1);
    assert.equal(sleeps.length, 1);
    // not retryable: final, and the message carries the safe reason, never free text
    fake.handle = () => ({ status: 409, body: { code: 'conflict', message: 'Fictional Person <fictional@example.test>', details: { reason: 'window_closed', retryable: false } } });
    await assert.rejects(t.bulkRows('b-final', rows(1)), (e: unknown) => e instanceof TargetError && e.status === 409 && e.tries === 1 && /window_closed/.test(e.message) && !/Fictional|example\.test/.test(e.message));
    // free text in the reason is dropped; the API key never appears
    fake.handle = () => ({ status: 400, body: { code: 'bad_request', details: { reason: `Fictional Person ${KEY}` } } });
    await assert.rejects(t.bulkRows('b-400', rows(1)), (e: unknown) => e instanceof TargetError && e.status === 400 && !/Fictional|aaa\.bbb/.test(e.message) && /bad_request/.test(e.message));
  });

  test('a_window_needs_a_session_token', async () => {
    await boot();
    const t = await open(); // no sessionToken
    fake.seen.length = 0;
    await assert.rejects(t.openWindow(24), TargetError);
    assert.equal(fake.seen.length, 0);
  });

  test('malformed_counts_in_a_reply_are_an_error', async () => {
    await boot();
    const t = await open();
    fake.handle = (req) => ({ status: 200, body: { ...(okRows(req.body).body as object), inserted: 'many' } });
    await assert.rejects(t.bulkRows(BATCH, rows(2)), TargetError);
    fake.handle = () => ({ status: 200, body: { results: [{ rowId: 'row-0', status: 'adopted' }], adopted: null, moved: 0, unchanged: 0, refused: 0 } });
    await assert.rejects(t.bulkRuns(BATCH, items(1)), TargetError);
    fake.handle = () => ({ status: 200, body: { results: [{ rowId: 'row-0', status: 'moved' }], adopted: 0, moved: 'one', unchanged: 0, refused: 0 } });
    await assert.rejects(t.bulkRuns(BATCH, items(1)), TargetError);
    fake.handle = () => ({ status: 200, body: { results: [{ rowId: 'row-0', status: 'moved' }], adopted: 0, unchanged: 0, refused: 0 } }); // an answer with no moved count is not trusted
    await assert.rejects(t.bulkRuns(BATCH, items(1)), TargetError);
    fake.handle = () => ({ status: 200, body: { inserted: 1 } });
    await assert.rejects(t.ledger(BATCH, [{ key: 'k', effectiveAt: 't', lines: [] }]), TargetError);
    await assert.rejects(t.history(BATCH, { rows: [{ rowId: 'r', entries: [{ key: 'k', at: 't' }] }] }), TargetError);
  });

  test('a_call_that_never_answers_times_out', async () => {
    await boot();
    const real = globalThis.fetch;
    const hang: typeof fetch = (input, init) =>
      String(input).includes('/rows/bulk')
        ? new Promise((_, no) => init?.signal?.addEventListener('abort', () => no(new Error('aborted'))))
        : real(input, { ...init, signal: undefined }); // the role check is not under test: no 20 ms limit on it, however loaded CI is
    const t = await openTarget({ url, apiKey: KEY, workspaceId: WS, sleep, fetch: hang, timeoutMs: 20 });
    await assert.rejects(t.bulkRows(BATCH, rows(1)), (e: unknown) => e instanceof TargetError && e.tries === 5);
    // the role check has a timeout too
    const hangRole: typeof fetch = (_i, init) => new Promise((_, no) => init?.signal?.addEventListener('abort', () => no(new Error('aborted'))));
    await assert.rejects(openTarget({ url, apiKey: KEY, workspaceId: WS, sleep, fetch: hangRole, timeoutMs: 20 }), TargetRefused);
  });
});
