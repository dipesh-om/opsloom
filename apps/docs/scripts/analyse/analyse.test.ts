import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyse } from './analyse.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'mini-nest');
const root = path.join(fixture, 'src');
const tsconfig = path.join(fixture, 'tsconfig.json');
const cli = path.join(here, 'cli.ts');

describe('code analyser', () => {
  test('a controller route lists its guards', () => {
    const m = analyse(root, { tsconfig });
    const create = m.routes.find((r) => r.handler === 'create');
    const get = m.routes.find((r) => r.handler === 'get');
    assert.equal(create?.method, 'POST');
    assert.equal(create?.path, '/v1/orders');
    assert.deepEqual(create?.guards, ['AuthGuard', 'RoleGuard']);
    assert.equal(get?.path, '/v1/orders/:id');
    assert.deepEqual(get?.guards, ['AuthGuard']);
    assert.match(create?.file ?? '', /orders\.controller\.ts$/);
    assert.ok((create?.line ?? 0) > 0);
  });

  test('route-level gate decorators join the guards, class level first, deduped, args rendered', () => {
    const m = analyse(root, { tsconfig });
    const g = (h: string) => m.routes.find((r) => r.handler === h)?.guards;
    assert.deepEqual(g('summary'), ['@TenantWorkspace()', '@RequirePermission(manage_reports)']);
    assert.deepEqual(g('health'), ['@TenantWorkspace()', '@Public()']);
    assert.deepEqual(g('close'), ['@TenantWorkspace()', '@RequirePermission(manage_reports)']);
    assert.deepEqual(g('create'), ['AuthGuard', 'RoleGuard']);
  });

  test('an any-of permission decorator is a gate too, with every key rendered', () => {
    const m = analyse(root, { tsconfig });
    assert.deepEqual(m.routes.find((r) => r.handler === 'exportAll')?.guards, ['@TenantWorkspace()', '@RequireAnyPermission(manage_reports, export_reports)']);
  });

  test('APP_GUARD providers become ordered globalGuards with their sites', () => {
    const m = analyse(root, { tsconfig });
    assert.deepEqual(m.globalGuards, ['AuthGuard', 'RoleGuard']);
    assert.equal(m.globalGuardSites.length, 2);
    assert.match(m.globalGuardSites[0]?.file ?? '', /app\.module\.ts$/);
    assert.ok((m.globalGuardSites[1]?.line ?? 0) > (m.globalGuardSites[0]?.line ?? 0));
  });

  test('this.<method>() inside a class is a calls edge, private methods included', () => {
    const m = analyse(root, { tsconfig });
    assert.ok(m.calls.some((c) => c.from === 'LedgerService.post' && c.to === 'LedgerService.insert'));
    assert.ok(m.calls.some((c) => c.from === 'LedgerService.audit' && c.to === 'LedgerService.post'));
    assert.equal(m.tableAccess.find((a) => a.at === 'LedgerService.insert')?.table, 'ledger_entries');
    assert.ok(!m.calls.some((c) => c.to === 'OrdersService.constructor' || c.to.endsWith('.db')));
  });

  test('ES-private #methods and #x = () => properties are edges and own their table accesses', () => {
    const m = analyse(root, { tsconfig });
    assert.ok(m.calls.some((c) => c.from === 'LedgerService.settle' && c.to === 'LedgerService.#postEntry'));
    assert.ok(m.calls.some((c) => c.from === 'LedgerService.#postEntry' && c.to === 'LedgerService.#insertEntry'));
    assert.ok(m.calls.some((c) => c.from === 'LedgerService.#again' && c.to === 'LedgerService.settle'));
    assert.ok(m.tableAccess.some((a) => a.at === 'LedgerService.#insertEntry' && a.table === 'ledger_entries'));
    assert.ok(!m.tableAccess.some((a) => a.at === 'LedgerService' && a.table === 'ledger_entries'));
  });

  test('scheduler and engine-handler registrations are async entries that reach the handler', () => {
    const m = analyse(root, { tsconfig });
    const sch = m.async.find((a) => a.kind === 'scheduler');
    assert.equal(sch?.name, 'shop_nightly');
    assert.ok(m.calls.some((c) => c.from === sch?.at && c.to === 'NightlyService.tick'));
    const eng = m.async.filter((a) => a.kind === 'engine').sort((a, b) => a.name.localeCompare(b.name));
    assert.deepEqual(eng.map((a) => a.name), ['shop.notify', 'shop.settle']);
    // an object-literal handler is reached from the registering method; `this` as the handler means the whole class
    assert.ok(m.calls.some((c) => c.from === eng[0]?.at && c.to === 'NightlyService.#notify'));
    assert.equal(eng[1]?.at, 'NightlyService');
  });

  test('constructor injection becomes a calls edge', () => {
    const m = analyse(root, { tsconfig });
    assert.ok(m.calls.some((c) => c.from === 'OrdersController.create' && c.to === 'OrdersService.place'));
    assert.ok(m.calls.some((c) => c.from === 'OrdersService.place' && c.to === 'StockService.reserve'));
    const svc = m.services.find((s) => s.name === 'OrdersService');
    assert.deepEqual(svc?.injects, ['StockService', 'JobsService', 'any']);
    assert.equal(svc?.module, 'ShopModule');
    assert.ok(svc?.methods.includes('place'));
  });

  test("selectFrom('orders') is a read of orders", () => {
    const m = analyse(root, { tsconfig });
    const t = m.tableAccess.find((a) => a.at === 'OrdersService.findOne' && a.table === 'orders');
    assert.equal(t?.op, 'read');
  });

  test('insertInto is a write', () => {
    const m = analyse(root, { tsconfig });
    for (const [at, table] of [['OrdersService.place', 'orders'], ['StockService.reserve', 'stock'], ['OrdersService.cancel', 'orders']]) {
      assert.equal(m.tableAccess.find((a) => a.at === at && a.table === table)?.op, 'write', `${at} ${table}`);
    }
  });

  test('built-in method names (toString, valueOf, hasOwnProperty) are not table accesses', () => {
    const m = analyse(root, { tsconfig });
    assert.ok(m.tableAccess.every((a) => a.op === 'read' || a.op === 'write'));
    assert.ok(!m.tableAccess.some((a) => a.at === 'StockService.describe'));
    assert.ok(!m.tableAccess.some((a) => ['hex', 'utf8'].includes(a.table)));
  });

  test('withSchema qualifies the table name', () => {
    const m = analyse(root, { tsconfig });
    assert.ok(m.tableAccess.some((a) => a.at === 'StockService.reserve' && a.table === 'warehouse.bins'));
  });

  test('a dynamic table name is recorded as <dynamic>', () => {
    const m = analyse(root, { tsconfig });
    const d = m.tableAccess.find((a) => a.at === 'OrdersService.archive');
    assert.equal(d?.table, '<dynamic>');
    assert.ok((d?.line ?? 0) > 0);
  });

  test('@QueueConsumer and EventBus.subscribe sites are async entries', () => {
    const m = analyse(root, { tsconfig });
    const q = m.async.filter((a) => a.kind === 'queue');
    assert.deepEqual(q.map((a) => a.name), ['shipping:ship', 'shipping:ship_retry']);
    assert.equal(q[0]?.at, 'ShipmentWorker');
    const e = m.async.find((a) => a.kind === 'event');
    assert.equal(e?.name, 'order.placed');
    assert.equal(e?.at, 'AuditListener.onModuleInit');
    const o = m.async.filter((a) => a.kind === 'outbox').map((a) => a.name).sort();
    assert.deepEqual(o, ['JobsService', 'order_outbox']);
  });

  test('output is deterministic with repo-relative forward-slash paths', () => {
    const a = JSON.stringify(analyse(root, { tsconfig }));
    assert.equal(a, JSON.stringify(analyse(root, { tsconfig })));
    assert.ok(!a.includes(os.homedir()));
    assert.ok(!a.includes('\\\\'));
  });

  test('--check exits 1 when the committed model differs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analyse-'));
    try {
      const out = path.join(dir, 'traces.json');
      const run = (...extra: string[]) =>
        spawnSync(process.execPath, [cli, '--root', root, '--tsconfig', tsconfig, '--out', out, ...extra], { encoding: 'utf8' });
      assert.equal(run().status, 0);
      assert.equal(run('--check').status, 0);
      fs.writeFileSync(out, '{"modules":[]}\n');
      const r = run('--check');
      assert.equal(r.status, 1);
      assert.match(r.stderr + r.stdout, /node apps\/docs\/scripts\/analyse\/cli\.ts --root /);
      assert.equal(fs.readFileSync(out, 'utf8'), '{"modules":[]}\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
