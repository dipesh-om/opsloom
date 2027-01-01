import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { inProcessHost } from '../../../../packages/functions/src/index.ts';
import { expected, runParityCase, type ParityCase } from '../../../../packages/logic/src/parity/run-case.ts';
import CASES_JSON from '../../../../packages/logic/src/parity/cases.json';

// Runs packages/logic/src/parity/cases.json (spec §12.4) through `runParityCase` in Chromium and in Node and expects
// identical answers, equal to the expected ones. Code rules run through the in-process host in Node and through
// `createBrowserFunctionHost()` (a module Web Worker) in the browser. Self-contained like the Functions parity suite
// (scripts/e2e/tests/functions/parity.e2e.ts): esbuild bundles the browser host, its worker, `runParityCase` and the
// case file, and a local HTTP server started here serves them. No apps or server needed. The browser runs in
// Pacific/Kiritimati with locale de-DE, so nothing may depend on the machine's zone or locale.

const root = path.resolve(__dirname, '../../../..');
const fnSrc = path.join(root, 'packages/functions/src');
const logicSrc = path.join(root, 'packages/logic/src');
const CASES = CASES_JSON as unknown as ParityCase[];

let server: http.Server;
let origin = '';

test.use({ timezoneId: 'Pacific/Kiritimati', locale: 'de-DE' });

test.beforeAll(async () => {
  const result = await build({
    absWorkingDir: root,
    entryPoints: {
      'hosts/browser': path.join(fnSrc, 'hosts/browser.ts'),
      'worker/entry': path.join(fnSrc, 'worker/entry.ts'),
      'logic/run-case': path.join(logicSrc, 'parity/run-case.ts'),
      'logic/cases': path.join(logicSrc, 'parity/cases.json'),
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    outdir: '/bundle',
    write: false,
    keepNames: false,
    logLevel: 'silent',
  });
  const files = new Map<string, { body: Buffer | string; type: string }>();
  for (const f of result.outputFiles) {
    const rel = '/' + path.relative('/bundle', f.path);
    files.set(rel, { body: Buffer.from(f.contents), type: 'text/javascript' });
    if (rel === '/worker/entry.js') files.set('/worker/entry.ts', { body: Buffer.from(f.contents), type: 'text/javascript' });
  }
  const wasm = require.resolve('@jitl/quickjs-wasmfile-release-sync/wasm', { paths: [path.join(root, 'packages/functions')] });
  files.set('/worker/emscripten-module.wasm', { body: readFileSync(wasm), type: 'application/wasm' });
  files.set('/', {
    type: 'text/html',
    body: `<!doctype html><meta charset="utf-8"><title>logic parity</title><script type="module">
      import { createBrowserFunctionHost } from '/hosts/browser.js';
      import { runParityCase } from '/logic/run-case.js';
      import cases from '/logic/cases.js';
      window.__parity = { createBrowserFunctionHost, runParityCase, cases };
      document.title = 'ready';
    </script>`,
  });
  server = http.createServer((req, res) => {
    const file = files.get(new URL(req.url ?? '/', 'http://x').pathname);
    if (!file) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-store' }).end(file.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

test.describe('[rules] parity of the shared case file in Chromium and Node @core', () => {
  test('every case gives the same answer in Chromium as in Node, and the expected one', async ({ page }) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(origin + '/');
    await expect(page).toHaveTitle('ready');
    const inBrowser = await page.evaluate(async () => {
      const { createBrowserFunctionHost, runParityCase, cases } = (window as any).__parity;
      const host = createBrowserFunctionHost();
      const out: { name: string; result: unknown }[] = [];
      try {
        for (const c of cases) out.push({ name: c.name, result: await runParityCase(c, { runner: host.run }) });
      } finally {
        await host.close();
      }
      return out;
    });
    expect(errors).toEqual([]);
    expect(inBrowser.length).toBe(CASES.length);

    const node = inProcessHost();
    const different: string[] = [];
    const unexpected: string[] = [];
    for (const [i, c] of CASES.entries()) {
      const n = await runParityCase(c, { runner: node.run });
      expect(inBrowser[i].name).toBe(c.name);
      if (JSON.stringify(inBrowser[i].result) !== JSON.stringify(n)) different.push(`${c.name}: browser ${JSON.stringify(inBrowser[i].result)} node ${JSON.stringify(n)}`);
      if (JSON.stringify(n) !== JSON.stringify(expected(c))) unexpected.push(c.name);
    }
    expect({ different, unexpected }).toEqual({ different: [], unexpected: [] });
  });
});
