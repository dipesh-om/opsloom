import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// [platform] A test (or its helper) that opens its OWN listener binds port 0 (the OS hands out a free one; read it back with address()).
// A port picked first and bound later (listen(0), close, then listen(thatPort)) races every other job on the shared CI box:
// "listen EADDRINUSE 127.0.0.1:<port>" (wb#754). wb-ci's reserved stack range (58000-59599) is excluded from ephemeral ports, so port 0 cannot hit a stack.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = execFileSync('git', ['ls-files', '*.ts', '*.mjs', '*.js'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter((f) => /(^|\/)(test|tests|e2e)\/|\.(test|spec|int-spec|contract-spec|e2e)\.[a-z]+$|^scripts\/(mocks|lib)\/|^packages\/ui\/visual\//.test(f) && !/node_modules/.test(f) && f !== 'scripts/no-fixed-listener-ports.test.mjs'); // the guard names the patterns it forbids

/** file -> why a non-zero listen argument is legitimate there. Keep this list short; every entry needs a reason. */
const ALLOW = {
  'scripts/lib/stack-ports.mjs': 'probes the reserved stack ports on purpose (is this stack port free?)',
  'scripts/lib/stack-ports.test.mjs': 'a helper whose port argument defaults to 0; the probes pass a port it has just been given',
  'scripts/mocks/server.mjs': 'the mock server takes its port from the caller; every test passes 0 (checked below), the CLI passes a configured port',
  'apps/server/test/support/app.ts': 'the app must know its port before it is built (signed URLs); it holds the reservation until the instant before it binds',
  'packages/ui/visual/serve.mjs': 'a dev server for the visual baselines, not a test listener (port is a CLI argument)',
};

const listenArgs = (src) => [...src.matchAll(/\.listen\(\s*([^,)\s]+)/g)].map((m) => ({ arg: m[1], index: m.index }));
const PICKERS = /\b(freePort|getPort|randomPort|findFreePort|getFreePort|pickPort)\b/;

describe('[platform] no fixed or picked-then-bound listener ports in tests', () => {
  test('the scan covers the test directories', () => {
    assert.ok(files.length > 100, `only ${files.length} files scanned`);
    assert.ok(files.includes('apps/server/test/support/app.ts'));
  });

  test('every listen call in a test or helper binds port 0, or is allowlisted with a reason', () => {
    const bad = [];
    for (const f of files) {
      if (ALLOW[f]) continue;
      const src = readFileSync(join(ROOT, f), 'utf8');
      for (const { arg, index } of listenArgs(src)) {
        if (arg !== '0') bad.push(`${f}:${src.slice(0, index).split('\n').length}  listen(${arg}…)`);
      }
    }
    assert.deepEqual(bad, [], `bind port 0 and read the port back with address():\n${bad.join('\n')}`);
  });

  test('no port-picker helper (listen on 0, close, return the number to be bound later)', () => {
    const bad = files.filter((f) => !ALLOW[f] && PICKERS.test(readFileSync(join(ROOT, f), 'utf8')) && !/^scripts\/e2e\//.test(f));
    assert.deepEqual(bad, [], `a picked port is free only until someone else binds it: ${bad.join(', ')}`);
  });

  test('the allowlisted app helper never closes a probe before the app binds: it holds a reservation', () => {
    const src = readFileSync(join(ROOT, 'apps/server/test/support/app.ts'), 'utf8');
    assert.ok(!PICKERS.test(src), 'app.ts still has a picker');
    assert.match(src, /reservePort\(/);
    assert.match(src, /reservation\.release\(\)/);
  });

  test('every mock-server test starts it on port 0', () => {
    const bad = [];
    for (const f of files.filter((x) => /^scripts\/mocks\/.*\.test\.mjs$/.test(x))) {
      for (const m of readFileSync(join(ROOT, f), 'utf8').matchAll(/startMockServer\(\s*\{([^}]*)\}/g)) {
        if (!/\bport:\s*0\b/.test(m[1])) bad.push(`${f}: startMockServer({${m[1].trim()}})`);
      }
    }
    assert.deepEqual(bad, []);
  });
});
