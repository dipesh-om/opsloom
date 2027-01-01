import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { build } from 'esbuild';

// Runs packages/functions/src/cases.json through `createBrowserFunctionHost()` in a Chromium module Web Worker and
// expects the same results as the server hosts (packages/functions/src/parity.test.ts). Self-contained: esbuild bundles
// the package's browser host, worker entry, `executeFunction` and the case file, and a local HTTP server started here
// serves them (a module Worker needs a real URL). No apps or server needed.
//
// Layout mirrors the source tree, so the host's `new URL('../worker/entry.ts', import.meta.url)` and the QuickJS
// variant's `new URL('emscripten-module.wasm', import.meta.url)` resolve without rewriting:
//   /hosts/browser.js  /worker/entry.ts (bundled JS)  /worker/emscripten-module.wasm  /index.js  /cases.js  /
// No `keepNames`: the helper/prelude source is shipped into the VM via Function#toString.

const root = path.resolve(__dirname, '../../../..');
const src = path.join(root, 'packages/functions/src');

let server: http.Server;
let origin = '';

test.beforeAll(async () => {
  const result = await build({
    absWorkingDir: root,
    entryPoints: {
      'hosts/browser': path.join(src, 'hosts/browser.ts'),
      'worker/entry': path.join(src, 'worker/entry.ts'),
      index: path.join(src, 'index.ts'),
      cases: path.join(src, 'cases.json'),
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
    // The browser host asks for the worker by its source name.
    if (rel === '/worker/entry.js') files.set('/worker/entry.ts', { body: Buffer.from(f.contents), type: 'text/javascript' });
  }
  const wasm = require.resolve('@jitl/quickjs-wasmfile-release-sync/wasm', { paths: [path.join(root, 'packages/functions')] });
  files.set('/worker/emscripten-module.wasm', { body: readFileSync(wasm), type: 'application/wasm' });
  files.set('/', {
    type: 'text/html',
    body: `<!doctype html><meta charset="utf-8"><title>functions parity</title><script type="module">
      import { createBrowserFunctionHost } from '/hosts/browser.js';
      import { executeFunction } from '/index.js';
      import cases from '/cases.js';
      window.__parity = { createBrowserFunctionHost, executeFunction, cases };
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

async function runCasesInPage(page: Page): Promise<{ failed: { name: string; got: unknown }[] }> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(origin + '/');
  await expect(page).toHaveTitle('ready');
  const result = await page.evaluate(async () => {
    const { createBrowserFunctionHost, executeFunction, cases } = (window as any).__parity;
    const same = (a: unknown, b: unknown): boolean => {
      if (Object.is(a, b)) return true;
      if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
      if (Array.isArray(a) !== Array.isArray(b)) return false;
      const ka = Object.keys(a as object), kb = Object.keys(b as object);
      return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && same((a as any)[k], (b as any)[k]));
    };
    const host = createBrowserFunctionHost();
    const failed: { name: string; got: unknown }[] = [];
    try {
      for (const c of cases) {
        const r = await executeFunction({ functionKey: c.name, ...c }, host);
        const pass = c.expect.ok ? r.ok && same(r.output, c.expect.output) : !r.ok && r.error?.code === c.expect.code;
        if (!pass) failed.push({ name: c.name, got: r });
      }
    } finally {
      await host.close();
    }
    return { failed, count: cases.length as number };
  });
  expect(errors).toEqual([]);
  expect(result.count).toBeGreaterThanOrEqual(30);
  return { failed: result.failed };
}

test.describe('[functions] parity in a browser Web Worker @core', () => {
  test('cases.json gives the same results in Chromium', async ({ page }) => {
    expect(await runCasesInPage(page)).toEqual({ failed: [] });
  });
});
