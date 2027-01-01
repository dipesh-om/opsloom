// Waiting for a stack's host ports (scripts/stack.mjs). A CI runner starts the next job's stack right after the previous
// one's `down`; docker can still hold the published ports for a moment (docker-proxy teardown), and `compose up` then
// fails with "bind: address already in use". Separate from lib/stack.mjs, which does no process access.
import { spawnSync } from 'node:child_process';
import net from 'node:net';

/** True when nothing listens on 127.0.0.1:<port> (compose publishes on 127.0.0.1; a 0.0.0.0 listener conflicts with it too). */
export function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

/** Who listens on a port, from `ss -ltnp`, or a note that it could not be told (the process line needs the same user or root). */
export function portHolder(port) {
  const r = spawnSync('ss', ['-ltnpH', `sport = :${port}`], { encoding: 'utf8' });
  const line = (r.stdout || '').trim().split('\n')[0];
  return line ? line.replace(/\s+/g, ' ') : 'holder unknown (ss shows none for this user)';
}

/**
 * Resolves once every port is free; after `timeoutMs` throws naming each port still taken and its holder. `ports` is
 * `{ name: port }`. `probe` and `holder` are injectable for the tests; an aborted `signal` ends the wait at once and
 * throws its reason.
 */
export async function waitForFreePorts(ports, { timeoutMs = 60_000, intervalMs = 1000, probe = portFree, holder = portHolder, log = console.error, signal } = {}) {
  const t0 = Date.now();
  let warned = false;
  for (;;) {
    signal?.throwIfAborted();
    const taken = [];
    for (const [name, port] of Object.entries(ports)) if (!(await probe(port))) taken.push([name, port]);
    if (!taken.length) return;
    if (Date.now() - t0 >= timeoutMs) {
      throw new Error(`host ports still in use after ${Math.round(timeoutMs / 1000)} s: ${taken.map(([n, p]) => `${n} ${p} (${holder(p)})`).join('; ')}`);
    }
    if (!warned) { log(`waiting for host ports ${taken.map(([n, p]) => `${n} ${p}`).join(', ')} to be free`); warned = true; }
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, intervalMs);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

/** Whether a failed `compose up` was a host-port clash (worth waiting and trying again). */
export const isBindError = (message) => /address already in use|failed to bind host port/i.test(String(message));

/**
 * `start()`, and when it fails with a host-port clash: `teardown()` the half-started stack (its first containers keep
 * their ports, so waiting without this runs out on the wrong port), wait for the ports, and `start()` once more. Any
 * other failure is thrown as it is. A second bind failure is thrown with the first one and, from `holders()` (optional), who holds the ports now: the
 * first error alone says nothing about why the wait did not help. When the teardown or the wait fails, the error says what the first start
 * failed with (and carries it as `cause`), so the original bind error is not lost behind the timeout.
 */
export async function startWithPortRetry({ start, teardown, ports, wait = waitForFreePorts, holders, signal }) {
  try { return await start(); } catch (e) {
    if (!isBindError(e.message)) throw e;
    try {
      await teardown();
      await wait(ports(), { signal });
    } catch (w) {
      throw new Error(`${w instanceof Error ? w.message : String(w)}\nthe first start failed with: ${e.message}`, { cause: e });
    }
    try { return await start(); } catch (e2) {
      if (!isBindError(e2.message)) throw e2;
      let held = '';
      try { held = (await holders?.()) ?? ''; } catch { /* the holders are a hint */ }
      const now = held ? `\nhost ports held now: ${held}` : '';
      throw new Error(`${e2.message}\nthe first start failed with: ${e.message}${now}`, { cause: e2 });
    }
  }
}
