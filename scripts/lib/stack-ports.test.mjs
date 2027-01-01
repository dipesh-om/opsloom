import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { composeArgs, retryDeps } from './stack.mjs';
import { isBindError, portFree, startWithPortRetry, waitForFreePorts } from './stack-ports.mjs';

// a wait that regresses (never gives up, never aborts) must end the test, not hold the process open: every real wait here also ends on this
const guard = () => AbortSignal.timeout(5000);
const listen = (port = 0) => new Promise((resolve) => { const s = net.createServer(); s.listen(port, '127.0.0.1', () => resolve(s)); });

describe('[platform] stack host-port wait', () => {
  test('portFree sees a real listener and sees the port free again once it closes', { timeout: 10_000 }, async () => {
    const s = await listen();
    const { port } = s.address();
    assert.equal(await portFree(port), false);
    await new Promise((r) => s.close(r));
    assert.equal(await portFree(port), true);
  });

  test('it waits for a port that is released a little later, then resolves', { timeout: 10_000 }, async () => {
    const s = await listen();
    const { port } = s.address();
    setTimeout(() => s.close(), 150);
    const t0 = Date.now();
    await waitForFreePorts({ db: port }, { timeoutMs: 5000, intervalMs: 50, log: () => {}, signal: guard() });
    assert.ok(Date.now() - t0 >= 100, 'it did not return while the port was held');
  });

  test('it gives up after the timeout and names the port, its name and the holder', { timeout: 10_000 }, async () => {
    const s = await listen();
    const { port } = s.address();
    try {
      await assert.rejects(
        waitForFreePorts({ db: port }, { timeoutMs: 200, intervalMs: 50, holder: () => 'users:(("docker-proxy",pid=42))', log: () => {}, signal: guard() }),
        (e) => e.message.includes(`db ${port}`) && e.message.includes('docker-proxy') && /in use after/.test(e.message),
      );
    } finally { await new Promise((r) => s.close(r)); }
  });

  test('it does not wait when every port is free, and it reports each taken port once while waiting', { timeout: 10_000 }, async () => {
    const logged = [];
    await waitForFreePorts({ a: 1, b: 2 }, { probe: async () => true, log: (m) => logged.push(m) });
    assert.deepEqual(logged, []);
    let calls = 0;
    await waitForFreePorts({ a: 1 }, { probe: async () => ++calls > 3, intervalMs: 1, log: (m) => logged.push(m) });
    assert.equal(logged.length, 1);
    assert.match(logged[0], /a 1/);
  });

  test('a compose bind failure is told apart from other failures', { timeout: 10_000 }, () => {
    assert.equal(isBindError('Error response from daemon: ... listen tcp4 127.0.0.1:58422: bind: address already in use'), true);
    assert.equal(isBindError('failed to bind host port 127.0.0.1:58426/tcp'), true);
    assert.equal(isBindError('pull access denied'), false);
  });

  const bind = () => new Error('Error response from daemon: listen tcp4 127.0.0.1:58426: bind: address already in use');
  const harness = (failures) => {
    const events = [];
    let n = 0;
    return {
      events,
      start: () => { events.push('start'); if (n++ < failures.length && failures[n - 1]) throw failures[n - 1]; return 'up'; },
      teardown: () => events.push('teardown'),
      ports: () => ({ db: 1 }),
      wait: async () => { events.push('wait'); },
    };
  };

  test('a bind failure takes the half-started stack down, waits for the ports, then starts once more', { timeout: 10_000 }, async () => {
    const h = harness([bind()]);
    assert.equal(await startWithPortRetry(h), 'up');
    assert.deepEqual(h.events, ['start', 'teardown', 'wait', 'start']);
  });

  test('a failure that is not a port clash is not retried', { timeout: 10_000 }, async () => {
    const h = harness([new Error('pull access denied')]);
    await assert.rejects(startWithPortRetry(h), /pull access denied/);
    assert.deepEqual(h.events, ['start']);
  });

  test('a second bind failure is thrown, not retried a second time', { timeout: 10_000 }, async () => {
    const h = harness([bind(), bind()]);
    await assert.rejects(startWithPortRetry(h), /address already in use/);
    assert.deepEqual(h.events, ['start', 'teardown', 'wait', 'start']);
  });

  test('a second bind failure keeps the first error and names who holds the ports now', { timeout: 10_000 }, async () => {
    const first = new Error('first: failed to bind host port 127.0.0.1:58522/tcp: address already in use');
    const second = new Error('second: failed to bind host port 127.0.0.1:58522/tcp: address already in use');
    const h = { ...harness([first, second]), holders: async () => 'db 58522 (LISTEN docker-proxy)' };
    await assert.rejects(startWithPortRetry(h), (e) => e.message.startsWith('second:') && /first start failed with: first:/.test(e.message) && /host ports held now: db 58522 \(LISTEN docker-proxy\)/.test(e.message) && e.cause === second);
    assert.deepEqual(h.events, ['start', 'teardown', 'wait', 'start']);
  });

  test('a second failure that is not a bind failure is thrown as it is, and a failing holder lookup does not hide the bind errors', { timeout: 10_000 }, async () => {
    await assert.rejects(startWithPortRetry({ ...harness([bind(), new Error('pull access denied')]), holders: async () => 'x' }), (e) => e.message === 'pull access denied');
    await assert.rejects(startWithPortRetry({ ...harness([bind(), bind()]), holders: async () => { throw new Error('ss missing'); } }), (e) => /address already in use/.test(e.message) && /first start failed with/.test(e.message) && !/held now/.test(e.message));
  });

  test('a start that works is not torn down or waited for', { timeout: 10_000 }, async () => {
    const h = harness([]);
    await startWithPortRetry(h);
    assert.deepEqual(h.events, ['start']);
  });

  test('when the wait gives up, the error keeps the first start\'s bind error', { timeout: 10_000 }, async () => {
    const h = { ...harness([bind()]), wait: async () => { throw new Error('host ports still in use after 60 s: db 1'); } };
    await assert.rejects(startWithPortRetry(h), (e) => /still in use after 60 s/.test(e.message) && /first start failed with: .*address already in use/.test(e.message) && /address already in use/.test(e.cause.message));
  });

  test('when the teardown itself fails, the error keeps the bind error and the down failure', { timeout: 10_000 }, async () => {
    const h = { ...harness([bind()]), teardown: async () => { throw new Error('down failed: daemon unreachable'); } };
    await assert.rejects(startWithPortRetry(h), (e) => /down failed: daemon unreachable/.test(e.message) && /first start failed with: .*address already in use/.test(e.message) && /address already in use/.test(e.cause.message));
  });

  test('an abort signal ends the port wait at once and throws its reason', { timeout: 10_000 }, async () => {
    const s = await listen();
    const { port } = s.address();
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('interrupted by SIGTERM')), 100);
    const t0 = Date.now();
    try {
      await assert.rejects(waitForFreePorts({ db: port }, { timeoutMs: 3000, intervalMs: 5000, log: () => {}, signal: ac.signal }), /interrupted by SIGTERM/);
      assert.ok(Date.now() - t0 < 4500, 'it did not sleep out the interval'); // the interval is 5000: sleeping it out cannot pass
    } finally { await new Promise((r) => s.close(r)); }
  });

  test('the signal reaches the wait of a retried start', { timeout: 10_000 }, async () => {
    const ac = new AbortController();
    const seen = [];
    const h = { ...harness([bind()]), signal: ac.signal, wait: async (_p, o) => { seen.push(o.signal); } };
    await startWithPortRetry(h);
    assert.deepEqual(seen, [ac.signal]);
  });
});

describe('[platform] stack teardown wiring', () => {
  const file = '/x/compose.yml';
  const make = (mail) => {
    const calls = [];
    const s = { project: 'wbs-lane-a', mail, ports: { pg: 1 } };
    const compose = (st, args) => { calls.push(composeArgs(st, file, args)); return ''; };
    const signal = new AbortController().signal;
    const waited = [];
    const deps = retryDeps(s, { compose, hostPorts: (st) => ({ db: st.ports.pg }), wait: async (ports, o) => { waited.push([ports, o]); }, signal });
    return { calls, deps, waited, signal };
  };

  test('start brings this project up; teardown takes it down by project, with the mail profile, never with --volumes', async () => {
    for (const mail of [false, true]) {
      const { calls, deps } = make(mail);
      await deps.start();
      await deps.teardown();
      assert.deepEqual(calls[0], ['compose', '-p', 'wbs-lane-a', '-f', file, ...(mail ? ['--profile', 'mail'] : []), 'up', '-d', '--build', '--wait', '--wait-timeout', '120']);
      assert.deepEqual(calls[1], ['compose', '-p', 'wbs-lane-a', '-f', file, '--profile', 'mail', 'down']);  // the opt-in profile always, so a mailpit container goes too
      assert.ok(!calls[1].includes('--volumes') && !calls[1].includes('-v'));
    }
  });

  test('the holders lookup gets this stack\'s ports, and is absent when not given', async () => {
    const s = { project: 'wbs-lane-a', mail: false, ports: { pg: 7 } };
    const got = [];
    const deps = retryDeps(s, { compose: () => '', hostPorts: (st) => ({ db: st.ports.pg }), wait: async () => {}, holders: async (ports) => { got.push(ports); return 'h'; } });
    assert.equal(await deps.holders(), 'h');
    assert.deepEqual(got, [{ db: 7 }]);
    assert.equal(retryDeps(s, { compose: () => '', hostPorts: () => ({}), wait: async () => {} }).holders, undefined);
  });

  test('ports come from the stack, and the wait gets them with the abort signal', async () => {
    const { deps, waited, signal } = make(false);
    assert.deepEqual(deps.ports(), { db: 1 });
    await deps.wait({ db: 1 }, { signal });
    assert.deepEqual(waited, [[{ db: 1 }, { signal }]]);
    assert.equal(deps.signal, signal);
  });
});
