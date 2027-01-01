import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { parse } from 'yaml';
import { applyPackage, dropActorIdSamples, holdBackCalcRefs, holdBackRelatedViews, holdBackStatusViews, holdBackViewPanels, stripTableDescriptions, useUtcTimezone } from './apply.mjs';

const DIR = join(import.meta.dirname, '../../../examples/sample-ops');
const SERVER = 'http://127.0.0.1:4573';
const WS = '5a3b0000-0000-4000-8000-000000000001';
const CFG = `/v1/workspaces/${WS}/config`;

function harness({ blocked = false, status = 'ready' } = {}) {
  const calls = [];
  let plans = 0;
  const fetch = async (url, init) => {
    const path = url.replace(SERVER, '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, auth: init.headers.authorization, body });
    let out = {};
    if (path === `${CFG}/plans`) out = { planId: `plan-${++plans}` };
    else if (init.method === 'GET') out = { id: path.split('/').pop(), status, blocked, findings: blocked ? [{ verdict: 'blocks', code: 'x_code', objectId: 'table:x' }] : [] };
    else if (path === `${CFG}/deployments`) out = { id: `dep-${body.planId}` };
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  return { calls, fetch };
}
const go = (h) => applyPackage({ dir: DIR, server: SERVER, ws: WS, ownerToken: 'tok-owner', approverToken: 'tok-approver', fetch: h.fetch, now: () => new Date('2026-10-21T20:00:00Z'), sleep: async () => {} });
const posts = (h) => h.calls.filter((c) => c.method === 'POST' && c.path === `${CFG}/plans`);

describe('[platform] Sample Ops apply', () => {
  test('plans as the owner, approves as the second user, then applies the plan id (three times: status columns first, then the related views, then their panels)', async () => {
    const h = harness();
    const r = await go(h);
    assert.deepEqual(r, { planId: 'plan-3', deploymentId: 'dep-plan-3' });
    assert.deepEqual(h.calls.map((c) => `${c.method} ${c.path.replace(CFG, '')} ${c.auth}`), [
      'POST /plans Bearer tok-owner',
      'GET /plans/plan-1 Bearer tok-owner',
      'POST /plans/plan-1/approve Bearer tok-approver',
      'POST /deployments Bearer tok-owner',
      'POST /plans Bearer tok-owner',
      'GET /plans/plan-2 Bearer tok-owner',
      'POST /plans/plan-2/approve Bearer tok-approver',
      'POST /deployments Bearer tok-owner',
      'POST /plans Bearer tok-owner',
      'GET /plans/plan-3 Bearer tok-owner',
      'POST /plans/plan-3/approve Bearer tok-approver',
      'POST /deployments Bearer tok-owner',
    ]);
  });

  test('sends what wb sends: package files without local-only directories, and the resolved local environment', async () => {
    const h = harness();
    await go(h);
    const req = posts(h)[1].body;
    assert.ok(Object.keys(req.files).includes('wb.yaml'));
    assert.ok(!Object.keys(req.files).some((f) => f.startsWith('environments/') || f.startsWith('e2e/') || f.startsWith('tests/access/') || f === 'README.md'));
    assert.equal(req.environment.name, 'local');
    assert.deepEqual(req.environment.schedules, { run: [] });
    assert.equal(req.environment.values.PARTS_SUPPLIER_URL, 'http://127.0.0.1:3999/parts');
    assert.deepEqual(req.environment.mocks['parts_supplier.get_part'], { part: { in_stock: 12, name: 'Fictional filter', sku: 'SKU-0001' } });
    assert.equal(req.minPlatformVersion, '1.0.0');
  });

  test('the directory connector follows the stack mock server when one is given, else the local default', async () => {
    const h = harness();
    await go(h);
    assert.equal(posts(h)[1].body.environment.values.SITE_DIRECTORY_URL, 'http://127.0.0.1:3999');
    const h2 = harness();
    await applyPackage({ dir: DIR, server: SERVER, ws: WS, ownerToken: 'o', approverToken: 'a', mocksUrl: 'http://127.0.0.1:41234/', fetch: h2.fetch, now: () => new Date('2026-10-21T20:00:00Z'), sleep: async () => {} });
    assert.equal(posts(h2)[1].body.environment.values.SITE_DIRECTORY_URL, 'http://127.0.0.1:41234');
    assert.equal(posts(h2)[1].body.environment.values.PARTS_SUPPLIER_URL, 'http://127.0.0.1:3999/parts');
  });

  test('schedule invokers are paused in what is sent, not in the package', async () => {
    const h = harness();
    await go(h);
    assert.match(posts(h)[1].body.files['workflows/work_order/workflow.yaml'], /enabled: false\n {4}key: daily_digest\n {4}kind: schedule/);
    assert.match(readFileSync(join(DIR, 'workflows/work_order/workflow.yaml'), 'utf8'), /enabled: true\n {4}key: daily_digest/);
  });

  test('two passes: status views come second, and a sample with an actor id is never sent', async () => {
    const h = harness();
    await go(h);
    const [first, second] = posts(h).map((c) => Object.keys(c.body.files));
    assert.ok(!first.includes('tables/work_orders/views/open.yaml'));
    assert.ok(second.includes('tables/work_orders/views/open.yaml'));
    for (const files of [first, second]) assert.ok(!files.includes('workflows/work_order/samples/invoice_needs_second_approver.yaml'));
    assert.ok(existsSync(join(DIR, 'tables/work_orders/views/open.yaml')));
    assert.ok(existsSync(join(DIR, 'workflows/work_order/samples/invoice_needs_second_approver.yaml')));
  });

  test('the journey view comes in the second pass and the form panel that reads it in the third', async () => {
    const h = harness();
    await go(h);
    const [a, b, c] = posts(h).map((x) => x.body.files);
    assert.doesNotMatch(a['tables/inspections/table.yaml'], /relatedViews/);
    assert.match(b['tables/inspections/table.yaml'], /key: journey/);
    assert.doesNotMatch(b['forms/inspection.yaml'], /view: journey/);
    assert.match(c['forms/inspection.yaml'], /view: journey/);
    assert.match(c['tables/inspections/table.yaml'], /key: journey/);
  });

  test('stops, naming the blocking findings, when the plan is blocked: no approval, no deployment', async () => {
    const h = harness({ blocked: true });
    await assert.rejects(go(h), /blocked by x_code at table:x/);
    assert.ok(!h.calls.some((c) => c.path.endsWith('/approve') || c.path.endsWith('/deployments')));
  });

  // #965: a token provider signs in again on a 401, and the poll is paced like the CLI's
  const withProviders = (h, issued, extra = {}) =>
    applyPackage({ dir: DIR, server: SERVER, ws: WS, ownerToken: async () => `owner-${++issued.owner}`, approverToken: async () => `approver-${++issued.approver}`, fetch: h.fetch, now: () => new Date('2026-10-21T20:00:00Z'), sleep: async () => {}, ...extra });
  const expireOnce = (h, token) => {
    let spent = false;
    return {
      ...h,
      fetch: async (url, init) => {
        if (!spent && init.headers.authorization === `Bearer ${token}` && init.method === 'POST' && url.endsWith('/plans')) {
          spent = true;
          return { ok: false, status: 401, text: async () => '{"code":"unauthenticated"}' };
        }
        return h.fetch(url, init);
      },
    };
  };

  test('a token provider is asked once per person, and the same token is used for every call', async () => {
    const h = harness();
    const issued = { owner: 0, approver: 0 };
    await withProviders(h, issued);
    assert.deepEqual(issued, { owner: 1, approver: 1 });
    assert.ok(h.calls.filter((c) => c.path.endsWith('/approve')).every((c) => c.auth === 'Bearer approver-1'));
    assert.ok(h.calls.filter((c) => !c.path.endsWith('/approve')).every((c) => c.auth === 'Bearer owner-1'));
  });
  test('a 401 signs the same person in again and retries that call once, with the new token from then on', async () => {
    const h = expireOnce(harness(), 'owner-1');
    const issued = { owner: 0, approver: 0 };
    await withProviders(h, issued);
    assert.deepEqual(issued, { owner: 2, approver: 1 });
    const plans = h.calls.filter((c) => c.method === 'POST' && c.path === `${CFG}/plans`);
    assert.equal(plans[0].auth, 'Bearer owner-2'); // the refused attempt never reached the harness's log
    assert.ok(h.calls.every((c) => c.auth !== 'Bearer owner-1'));
  });
  test('a second 401 on the retried call is an error, and a fixed token string (no provider) cannot sign in again', async () => {
    const always401 = { calls: [], fetch: async () => ({ ok: false, status: 401, text: async () => 'no' }) };
    await assert.rejects(withProviders(always401, { owner: 0, approver: 0 }), /answered 401/);
    const h = expireOnce(harness(), 'tok-owner');
    await assert.rejects(go(h), /answered 401/);
  });
  test('the plan is polled every 2.5 s, not every 0.5 s', async () => {
    const waits = [];
    let polls = 0;
    const h = harness();
    const fetch = async (url, init) => {
      if (init.method === 'GET') return { ok: true, status: 200, text: async () => JSON.stringify({ status: ++polls < 3 ? 'running' : 'ready', blocked: false, findings: [] }) };
      return h.fetch(url, init);
    };
    await applyPackage({ dir: DIR, server: SERVER, ws: WS, ownerToken: 'o', approverToken: 'a', fetch, sleep: async (ms) => void waits.push(ms) });
    assert.deepEqual(waits.slice(0, 2), [2500, 2500]);
  });
  test('a plan still running at the 30 minute deadline stops with a clear error, no approval and no deployment', async () => {
    const h = harness({ status: 'running' });
    let t = 0;
    await assert.rejects(applyPackage({ dir: DIR, server: SERVER, ws: WS, ownerToken: 'o', approverToken: 'a', fetch: h.fetch, sleep: async (ms) => void (t += ms), clock: () => t }), /gave up waiting for the plan/);
    assert.ok(t >= 30 * 60_000 - 2500 && t <= 30 * 60_000);
    assert.equal(h.calls.some((c) => c.path.endsWith('/approve') || c.path === `${CFG}/deployments`), false);
  });

  test('rules start on the UTC build day, not on the fixed date of the file', async () => {
    const h = harness();
    await go(h);
    assert.match(posts(h)[1].body.files['rules/sla_band/rule.yaml'], /^effectiveFrom: "2026-10-21"$/m);
    assert.match(readFileSync(join(DIR, 'rules/sla_band/rule.yaml'), 'utf8'), /^effectiveFrom: "2026-01-01"$/m);
  });

  test('calculated columns come in the second pass, after their input columns exist', async () => {
    const h = harness();
    await go(h);
    const [first, second] = posts(h).map((c) => c.body.files['tables/work_orders/table.yaml']);
    assert.ok(!posts(h)[0].body.files['reports/sla_breaches.yaml']);
    assert.ok(posts(h)[1].body.files['reports/sla_breaches.yaml']);
    assert.doesNotMatch(first, /rule: labour_cost/);
    assert.match(first, /key: labour_hours/);
    assert.match(second, /rule: labour_cost/);
    assert.match(readFileSync(join(DIR, 'tables/work_orders/table.yaml'), 'utf8'), /rule: labour_cost/);
  });

  test('update: one plan carries the whole package, and drift is accepted on approval and apply', async () => {
    const h = harness();
    await applyPackage({ dir: DIR, server: SERVER, ws: WS, ownerToken: 'tok-owner', approverToken: 'tok-approver', update: true, fetch: h.fetch, sleep: async () => {} });
    assert.equal(posts(h).length, 1);
    const sent = posts(h)[0].body.files;
    assert.ok(Object.keys(sent).some((f) => f.startsWith('reports/')), 'nothing is held back');
    assert.deepEqual(h.calls.find((c) => c.path.endsWith('/approve')).body, { accept: ['drift'] });
    assert.deepEqual(h.calls.find((c) => c.path === `${CFG}/deployments`).body.accept, ['drift']);
  });
  test('update: a plan blocked by anything but drift is refused, with no approval and no deployment', async () => {
    const h = harness({ blocked: true }); // blocked by x_code
    await assert.rejects(applyPackage({ dir: DIR, server: SERVER, ws: WS, ownerToken: 'tok-owner', approverToken: 'tok-approver', update: true, fetch: h.fetch, sleep: async () => {} }), /x_code/);
    assert.equal(h.calls.some((c) => c.path.endsWith('/approve') || c.path === `${CFG}/deployments`), false);
  });
  test('holdBackCalcRefs drops calculated columns from views, and (lateRelatedViews) every related view, until restored', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'calc-refs-'));
    try {
      mkdirSync(join(tmp, 'tables/a/views'), { recursive: true });
      mkdirSync(join(tmp, 'tables/b'), { recursive: true });
      const a = 'key: a\ncolumns:\n  - key: x\n    type: number\n  - key: total\n    type: number\n    calc: { rule: r }\n';
      const view = 'key: v\ncolumns:\n  - key: x\n    position: 1\n  - key: total\n    position: 2\nsorts:\n  - column: total\n    dir: asc\nfilters: []\ngroupBy: null\n';
      const b = 'key: b\nsettings:\n  relatedViews:\n    - key: as\n      source: { kind: link, linkColumn: a.b }\n      columns: [x, total]\ncolumns: []\n';
      writeFileSync(join(tmp, 'tables/a/table.yaml'), a);
      writeFileSync(join(tmp, 'tables/a/views/v.yaml'), view);
      writeFileSync(join(tmp, 'tables/b/table.yaml'), b);
      const restore = holdBackCalcRefs(tmp, { lateRelatedViews: true });
      const held = readFileSync(join(tmp, 'tables/a/views/v.yaml'), 'utf8');
      assert.ok(!held.includes('total'), held);
      assert.ok(!readFileSync(join(tmp, 'tables/b/table.yaml'), 'utf8').includes('relatedViews'));
      restore();
      assert.equal(readFileSync(join(tmp, 'tables/a/views/v.yaml'), 'utf8'), view);
      assert.equal(readFileSync(join(tmp, 'tables/b/table.yaml'), 'utf8'), b);
      // without lateRelatedViews a related view stays and only loses its calculated column
      holdBackCalcRefs(tmp);
      const kept = readFileSync(join(tmp, 'tables/b/table.yaml'), 'utf8');
      assert.ok(kept.includes('relatedViews') && !kept.includes('total'), kept);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  test('holdBackCalcRefs drops calculated columns from the record layout (and an emptied section) until restored', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'calc-layout-'));
    try {
      mkdirSync(join(tmp, 'tables/a'), { recursive: true });
      const a = 'key: a\ncolumns:\n  - key: x\n    type: number\n  - key: total\n    type: number\n    calc:\n      rule: r\nsettings:\n  recordLayout:\n    sections:\n      - key: s1\n        label: One\n        fields:\n          - x\n          - total\n      - key: s2\n        label: Two\n        fields:\n          - total\n';
      writeFileSync(join(tmp, 'tables/a/table.yaml'), a);
      const restore = holdBackCalcRefs(tmp);
      const held = readFileSync(join(tmp, 'tables/a/table.yaml'), 'utf8');
      assert.ok(!/- total/.test(held) && held.includes('- x') && !held.includes('s2'), held);
      restore();
      assert.equal(readFileSync(join(tmp, 'tables/a/table.yaml'), 'utf8'), a);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  test('the sample work-order layout names no calculated column in the first pass', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'calc-layout-so-'));
    try {
      cpSync(DIR, tmp, { recursive: true });
      holdBackCalcRefs(tmp);
      const doc = parse(readFileSync(join(tmp, 'tables/work_orders/table.yaml'), 'utf8'));
      const calc = new Set(['labour_cost', 'sla_band']);
      const named = doc.settings.recordLayout.sections.flatMap((s) => s.fields);
      assert.ok(named.includes('labour_hours') && !named.some((f) => calc.has(f)), named.join());
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  test('the package directory itself is not modified', async () => {
    const before = readFileSync(join(DIR, 'environments/local.yaml'), 'utf8');
    await go(harness());
    assert.equal(readFileSync(join(DIR, 'environments/local.yaml'), 'utf8'), before);
  });
});

describe('[testing] stripTableDescriptions', () => {
  test('drops the table description in a copy and leaves the package alone', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'so-strip-'));
    try {
      cpSync(DIR, tmp, { recursive: true });
      stripTableDescriptions(tmp);
      assert.doesNotMatch(readFileSync(join(tmp, 'tables/sites/table.yaml'), 'utf8'), /^description:/m);
      assert.match(readFileSync(join(DIR, 'tables/sites/table.yaml'), 'utf8'), /^description:/m);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the applied copy keeps the workspace in UTC: its settings file does not switch the timezone mid-apply', () => {
    const copy = mkdtempSync(join(tmpdir(), 'so-tz-'));
    try {
      cpSync(DIR, copy, { recursive: true });
      assert.match(readFileSync(join(copy, 'workspace/settings.yaml'), 'utf8'), /^timezone: Asia\/Kolkata$/m);
      useUtcTimezone(copy);
      const text = readFileSync(join(copy, 'workspace/settings.yaml'), 'utf8');
      assert.match(text, /^timezone: UTC$/m);
      assert.match(text, /businessHours:/);
      assert.match(readFileSync(join(DIR, 'workspace/settings.yaml'), 'utf8'), /^timezone: Asia\/Kolkata$/m);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  test('the package is applied as it is sent: every plan carries the UTC settings file', async () => {
    const h = harness();
    await go(h);
    for (const c of posts(h)) assert.match(c.body.files['workspace/settings.yaml'], /^timezone: UTC$/m);
  });
});

describe('[platform] Sample Ops apply: related views that follow a status column', () => {
  test('the first pass leaves a step view out and the second puts it back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'held-'));
    try {
      cpSync(DIR, dir, { recursive: true });
      const file = join(dir, 'tables/inspections/table.yaml');
      const before = readFileSync(file, 'utf8');
      assert.ok(before.includes('statusColumn: status'));
      const restoreTable = holdBackRelatedViews(dir);
      const restore = () => {
        restorePanels();
        restoreTable();
      };
      const restorePanels = holdBackViewPanels(dir, restoreTable.heldKeys);
      const held = readFileSync(file, 'utf8');
      assert.ok(!held.includes('relatedViews') && !held.includes('statusColumn'));
      const form = join(dir, 'forms/inspection.yaml');
      assert.ok(!readFileSync(form, 'utf8').includes('view: journey')); // the panel that reads the held view waits too
      restore();
      assert.equal(readFileSync(file, 'utf8'), before);
      assert.ok(readFileSync(form, 'utf8').includes('view: journey'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('[platform] Sample Ops apply: the schedules each pass sends', () => {
  /** A copy of Sample Ops whose environment file lists `schedules`, applied with the fake fetch; the copy is removed. */
  async function applyListing(schedules, opts = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'so-sched-'));
    try {
      cpSync(DIR, dir, { recursive: true });
      const file = join(dir, 'environments/local.yaml');
      writeFileSync(file, readFileSync(file, 'utf8').replace('schedules: []', `schedules: ${JSON.stringify(schedules)}`));
      const h = harness();
      await applyPackage({ dir, server: SERVER, ws: WS, ownerToken: 'tok-owner', approverToken: 'tok-approver', fetch: h.fetch, now: () => new Date('2026-10-21T20:00:00Z'), sleep: async () => {}, ...opts });
      return posts(h).map((c) => ({ run: c.body.environment.schedules.run, files: Object.keys(c.body.files) }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const listed = ['workflow:work_order.daily_digest', 'report:sla_breaches', 'report:work_orders_by_region'];

  test('a report entry is left out while its file is held back, and the last pass sends the file\'s list as it is', async () => {
    const [p1, p2, p3] = await applyListing(listed);
    assert.ok(!p1.files.some((f) => f.startsWith('reports/')));
    assert.deepEqual(p1.run, ['workflow:work_order.daily_digest']);
    assert.ok(p2.files.includes('reports/sla_breaches.yaml'));
    assert.deepEqual(p2.run, listed);
    assert.deepEqual(p3.run, listed);
  });

  test('every entry whose object a pass carries is sent in that pass, and the list of the last pass is exactly the file\'s', async () => {
    for (const pass of await applyListing(listed)) {
      for (const e of pass.run) {
        const [kind, key] = e.split(':');
        if (kind === 'report') assert.ok(pass.files.includes(`reports/${key}.yaml`), e);
      }
    }
  });

  test('a workflow entry is sent in every pass', async () => {
    for (const pass of await applyListing(['workflow:work_order.daily_digest'])) assert.deepEqual(pass.run, ['workflow:work_order.daily_digest']);
  });

  test('an entry that names an object the files never carry is still sent (the server refuses it, the script does not hide it)', async () => {
    for (const pass of await applyListing(['report:no_such_report'])) assert.deepEqual(pass.run, ['report:no_such_report']);
  });

  test('update: the one request sends the full list', async () => {
    const passes = await applyListing(listed, { update: true });
    assert.equal(passes.length, 1);
    assert.deepEqual(passes[0].run, listed);
    assert.ok(passes[0].files.includes('reports/sla_breaches.yaml'));
  });

  test('an empty list is sent as an empty list in every pass', async () => {
    for (const pass of await applyListing([])) assert.deepEqual(pass.run, []);
  });
});
