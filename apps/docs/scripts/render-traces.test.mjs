import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderTraces } from './render-traces.mjs';

// DOCS-T7: the architecture pages. Pure input (the analyser model and the tables snapshot), so these need no database.
const here = path.dirname(fileURLToPath(import.meta.url));
const ATLAS = ['l1-context.html', 'l2-containers.html', 'l3-server-ledger.html'];
const ctl = 'apps/server/src/modules';
const model = () => ({
  globalGuards: ['JwtGuard', 'TenantGuard'],
  globalGuardSites: [{ guard: 'JwtGuard', file: 'apps/server/src/app.module.ts', line: 114 }, { guard: 'TenantGuard', file: 'apps/server/src/app.module.ts', line: 115 }],
  modules: [{ name: 'SalesModule', imports: [] }, { name: 'LedgerModule', imports: [] }],
  routes: [
    { method: 'GET', path: '/v1/orders/:id', controller: 'OrdersController', handler: 'get', guards: ['AuthGuard'], file: `${ctl}/sales/orders.controller.ts`, line: 10 },
    { method: 'POST', path: '/v1/pay', controller: 'PayController', handler: 'pay', guards: ['AuthGuard', 'TenantGuard'], file: `${ctl}/sales/pay.controller.ts`, line: 20 },
    { method: 'POST', path: '/v1/refund', controller: 'RefundController', handler: 'refund', guards: ['@RequirePermission(manage_refunds)'], file: `${ctl}/sales/refund.controller.ts`, line: 8 },
    { method: 'GET', path: '/v1/health', controller: 'HealthController', handler: 'health', guards: ['@Public()'], file: `${ctl}/sales/health.controller.ts`, line: 6 },
    { method: 'GET', path: '/v1/ping', controller: 'PingController', handler: 'ping', guards: [], file: `${ctl}/sales/ping.controller.ts`, line: 5 },
  ],
  services: [
    { name: 'OrdersService', module: 'SalesModule', methods: ['get'], injects: [], file: `${ctl}/sales/orders.service.ts` },
    { name: 'PayService', module: 'SalesModule', methods: ['pay'], injects: ['LedgerService'], file: `${ctl}/sales/pay.service.ts` },
    { name: 'LedgerService', module: 'LedgerModule', methods: ['post'], injects: [], file: `${ctl}/ledger/ledger.service.ts` },
  ],
  calls: [
    { from: 'OrdersController.get', to: 'OrdersService.get', file: `${ctl}/sales/orders.controller.ts`, line: 12 },
    { from: 'PayController.pay', to: 'PayService.pay', file: `${ctl}/sales/pay.controller.ts`, line: 22 },
    { from: 'RefundController.refund', to: 'RefundService.refund', file: `${ctl}/sales/refund.controller.ts`, line: 10 },
    { from: 'RefundService.refund', to: 'RefundService.insert', file: `${ctl}/sales/refund.service.ts`, line: 20 },
    { from: 'RefundService.insert', to: 'RefundService.refund', file: `${ctl}/sales/refund.service.ts`, line: 30 },
    { from: 'PayService.pay', to: 'LedgerService.post', file: `${ctl}/sales/pay.service.ts`, line: 40 },
  ],
  tableAccess: [
    { at: 'OrdersService.get', table: 'orders', op: 'read', file: `${ctl}/sales/orders.service.ts`, line: 30 },
    { at: 'PayService.pay', table: 'orders', op: 'read', file: `${ctl}/sales/pay.service.ts`, line: 35 },
    { at: 'RefundService.insert', table: 'ledger_entries', op: 'write', file: `${ctl}/sales/refund.service.ts`, line: 28 },
    { at: 'LedgerService.post', table: 'ledger_entries', op: 'write', file: `${ctl}/ledger/ledger.service.ts`, line: 77 },
  ],
  async: [
    { at: 'PayService.pay', kind: 'outbox', name: 'payment.done', file: `${ctl}/sales/pay.service.ts`, line: 50 },
    { at: 'NightlyService.constructor', kind: 'scheduler', name: 'sales_nightly', file: `${ctl}/sales/nightly.service.ts`, line: 9 },
    { at: 'RefundService', kind: 'engine', name: 'sales.refund', file: `${ctl}/sales/refund.service.ts`, line: 5 },
    { at: 'ReceiptWorker.onModuleInit', kind: 'queue', name: 'send_receipt', file: `${ctl}/sales/receipt.worker.ts`, line: 12 },
  ],
});
const tbl = (name, mod) => ({ schema: 'public', name, module: mod, columns: [], fks: [], indexes: [], json: [] });
const tables = () => ({ tables: [tbl('orders', 'sales'), tbl('ledger_entries', 'ledger')], stateMachines: [], jobs: [] });

const render = (m = model(), t = tables()) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-traces-'));
  const files = renderTraces(m, t, out, { atlas: ATLAS });
  return { out, files, read: (f) => fs.readFileSync(path.join(out, f), 'utf8') };
};
const section = (text, head) => {
  const parts = text.split(/^## /m);
  const s = parts.find((p) => p.startsWith(head));
  return s ?? '';
};

describe('architecture pages', () => {
  test("a route's ladder has all six layers, with an empty layer shown as \"none\"", () => {
    const { read, files } = render();
    const ping = files.find((f) => f.includes('flows/routes/') && f.includes('ping'));
    assert.ok(ping, files.join(','));
    const text = read(ping);
    for (const l of ['L0 Entry', 'L1 Gate', 'L2 Service', 'L3 Internal calls', 'L4 Data', 'L5 After commit']) assert.ok(section(text, l), `${l} missing`);
    assert.match(section(text, 'L2 Service'), /^L2 Service\n\nnone\n/);
    assert.match(section(text, 'L4 Data'), /\nnone\n/);
    assert.match(section(text, 'L0 Entry'), /apps\/server\/src\/modules\/sales\/ping\.controller\.ts:5/);
    const pay = read(files.find((f) => f.includes('flows/routes/') && f.includes('pay')));
    assert.match(section(pay, 'L1 Gate'), /AuthGuard.*TenantGuard/s);
    assert.match(section(pay, 'L2 Service'), /PayService\.pay.*pay\.controller\.ts:22/s);
    assert.match(section(pay, 'L3 Internal calls'), /LedgerService\.post.*pay\.service\.ts:40/s);
    assert.match(section(pay, 'L4 Data'), /ledger_entries.*ledger\.service\.ts:77/s);
    assert.match(section(pay, 'L5 After commit'), /payment\.done.*pay\.service\.ts:50/s);
    assert.match(pay, /```mermaid\nsequenceDiagram/);
    assert.match(pay, /<Review id="[^"]+" \/>/);
  });

  test('a flow that writes a ledger table gets a money path block', () => {
    const { read, files } = render();
    const pay = read(files.find((f) => f.includes('flows/routes/') && f.includes('pay')));
    const money = section(pay, 'Money path');
    assert.match(money, /ledger_entries/);
    assert.match(money, /PayController\.pay/);
    assert.match(money, /LedgerService\.post/);
    const orders = read(files.find((f) => f.includes('flows/routes/') && f.includes('orders')));
    assert.doesNotMatch(orders, /Money path/);
  });

  test('the gate lists the global guards in order, then the route decorators, each with file:line', () => {
    const { read, files } = render();
    const gate = section(read(files.find((f) => f.includes('flows/routes/') && f.includes('refund'))), 'L1 Gate');
    const at = (s) => gate.indexOf(s);
    assert.ok(at('JwtGuard') > 0 && at('JwtGuard') < at('TenantGuard') && at('TenantGuard') < at('@RequirePermission(manage_refunds)'), gate);
    assert.match(gate, /JwtGuard.*app\.module\.ts:114/);
    assert.match(gate, /manage_refunds.*refund\.controller\.ts:8/);
    assert.doesNotMatch(gate, /none/);
    // a model without globalGuards (older snapshot) still renders, and an empty gate is "none"
    const m = model();
    delete m.globalGuards;
    delete m.globalGuardSites;
    const o = render(m);
    assert.match(section(o.read(o.files.find((f) => f.includes('flows/routes/') && f.includes('ping'))), 'L1 Gate'), /Route guards: none/);
  });

  test('a @Public route says the JwtGuard is skipped; other routes do not', () => {
    const { read, files } = render();
    const gate = (frag) => section(read(files.find((f) => f.includes('flows/routes/') && f.includes(frag))), 'L1 Gate');
    assert.match(gate('health'), /JwtGuard.*skipped.*@Public/);
    assert.doesNotMatch(gate('ping'), /skipped/);
  });

  test('scheduled jobs and engine handlers get job pages, and an engine handler that writes a ledger table gets a money path', () => {
    const { read, files } = render();
    const jobs = files.filter((f) => f.includes('flows/jobs/'));
    const sch = jobs.find((f) => read(f).includes('sales_nightly'));
    const eng = jobs.find((f) => read(f).includes('sales.refund'));
    assert.ok(sch && eng, jobs.join(','));
    assert.match(read(sch), /scheduled job/);
    assert.match(read(eng), /engine handler/);
    // a sibling registration in the same method is not an after-commit effect of this handler
    assert.doesNotMatch(section(read(eng), 'L5 After commit'), /sales_nightly|engine handler/);
    assert.match(section(read(eng), 'Money path'), /RefundService\.insert/);
  });

  test('a flow reaching a ledger write through a this.-call cycle gets a money path', () => {
    const { read, files } = render();
    const text = read(files.find((f) => f.includes('flows/routes/') && f.includes('refund')));
    const money = section(text, 'Money path');
    assert.match(money, /RefundService\.insert/);
    assert.match(money, /RefundController\.refund.*RefundService\.refund.*RefundService\.insert/);
  });

  test('matrix cells link to the flows that touch them', () => {
    const { read, files } = render();
    const m = files.find((f) => f.startsWith('matrices/') && f.includes('ledger'));
    assert.ok(m, files.join(','));
    const text = read(m);
    const row = text.split('\n').find((l) => l.startsWith('| `LedgerService`'));
    assert.ok(row, text);
    assert.match(row, /W/);
    assert.match(row, /<Review id="[^"]+" \/>/);
    const link = /\]\((\.\.\/flows\/routes\/[^)]+\.mdx)\)/.exec(row);
    assert.ok(link, row);
    assert.ok(files.includes(path.posix.normalize(path.posix.join(path.posix.dirname(m), link[1]))), `${link[1]} is not a written page`);
    // the service x service matrix: PayService calls LedgerService, and the cell links to the pay flow
    const sales = read(files.find((f) => f.startsWith('matrices/') && f.includes('sales')));
    const callRow = sales.split('## Service x service')[1].split('\n').find((l) => /^\| `PayService` \| 1 \[1\]\(\.\.\/flows\/routes\//.test(l));
    assert.ok(callRow, sales);
    assert.match(callRow, /<Review id="cell:call:PayService\/LedgerService" \/>/);
  });

  test('every route in traces.json has a level-4 page', () => {
    const traces = JSON.parse(fs.readFileSync(path.join(here, '../data/traces.json'), 'utf8'));
    const tabs = JSON.parse(fs.readFileSync(path.join(here, '../data/tables.json'), 'utf8'));
    const { files, read } = render(traces, tabs);
    const pages = files.filter((f) => /^flows\/routes\/.+\.mdx$/.test(f));
    assert.equal(pages.length, traces.routes.length);
    assert.equal(new Set(pages).size, pages.length);
    for (const r of traces.routes) {
      const hit = pages.filter((f) => read(f).includes(`\`${r.method} ${r.path.replace(/`/g, "'")}\``) && read(f).includes(`${r.file}:${r.line}`));
      assert.ok(hit.length >= 1, `${r.method} ${r.path}`);
    }
    for (const f of pages) assert.match(read(f), /<Review id="[^"]+" \/>/, f);
    const jobs = files.filter((f) => /^flows\/jobs\/.+\.mdx$/.test(f));
    assert.equal(jobs.length, traces.async.length);
    assert.ok(read('index.mdx').includes('Engine effects'));
  });

  test('hostile names are escaped for MDX and cannot leave the out dir', () => {
    const m = model();
    m.routes.push({ method: 'GET', path: '/v1/{id}/<x>|y/../../etc', controller: 'EvilController', handler: 'go', guards: [], file: `${ctl}/../../evil/x.controller.ts`, line: 1 });
    m.routes.push({ method: 'GET', path: '/v1/orders/{id}', controller: 'OrdersController', handler: 'get', guards: [], file: `${ctl}/sa{les}/o.ts`, line: 2 });
    const { out, files, read } = render(m);
    for (const f of files) {
      assert.match(f, /^[A-Za-z0-9_./-]+$/, f);
      assert.ok(!f.split('/').includes('..'), f);
      assert.ok(path.resolve(out, f).startsWith(path.resolve(out) + path.sep), f);
      if (!f.endsWith('.mdx')) continue;
      const stripped = read(f).replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '').replace(/<Review id="[^"]*" \/>/g, '').replace(/^---\n[\s\S]*?\n---\n/, '');
      assert.doesNotMatch(stripped, /[{}<>]/, `${f}: ${stripped.match(/.*[{}<>].*/)?.[0]}`);
      assert.doesNotMatch(read(f), /<Review id="[^"]*[^"A-Za-z0-9_.:\/-][^"]*"/, f);
    }
  });

  test('a table named like its module links to the folder route (Docusaurus index rule)', () => {
    const t = tables();
    t.tables.push(tbl('ledger', 'ledger'));
    const m = model();
    m.tableAccess.push({ at: 'LedgerService.post', table: 'ledger', op: 'write', file: `${ctl}/ledger/ledger.service.ts`, line: 80 });
    const { read, files } = render(m, t);
    const pay = read(files.find((f) => f.includes('flows/routes/') && f.includes('pay')));
    assert.match(pay, /\]\(\/generated\/data-model\/ledger\)/);
    assert.match(pay, /\]\(\/generated\/data-model\/ledger\/ledger_entries\)/);
  });

  test('output is deterministic, sorted and free of timestamps and absolute paths', () => {
    const a = render();
    const m = model();
    for (const k of Object.keys(m)) if (!k.startsWith('globalGuard')) m[k].reverse(); // global guard order is meaningful
    const t = tables();
    t.tables.reverse();
    const b = render(m, t);
    assert.deepEqual(a.files, b.files);
    assert.deepEqual(a.files, [...a.files].sort());
    for (const f of a.files) {
      assert.equal(a.read(f), b.read(f), f);
      assert.doesNotMatch(a.read(f), /\/home\/|\/tmp\/|\d{4}-\d{2}-\d{2}T\d|file:\/\//, f);
    }
  });

  test('levels 1 to 3 link to the atlas pages and the index lists every level', () => {
    const { read, files } = render();
    assert.match(read('system.mdx'), /\/docs\/architecture\/atlas\/l1-context\.html/);
    assert.match(read('services.mdx'), /\/docs\/architecture\/atlas\/l2-containers\.html/);
    assert.match(read('apps-and-packages.mdx'), /\/docs\/architecture\/atlas\/l3-server-ledger\.html/);
    const idx = read('index.mdx');
    for (const l of ['system.mdx', 'services.mdx', 'apps-and-packages.mdx', 'flows/index.mdx']) assert.ok(idx.includes(`](./${l})`), l);
    assert.ok(files.includes('_category_.json'));
  });
});
