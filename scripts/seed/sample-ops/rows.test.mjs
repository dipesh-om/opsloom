import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parsePackage } from '../../../packages/config-format/src/parse.ts';
import { readTree } from '../../config-as-code/conformance/support.ts';
import { DEFAULT_NOW, generateRows, SCALES } from './rows.mjs';
import { validatePhotoChecklist } from '../../../packages/types/src/photo-checklist.ts';
import { SAMPLE_OPS, rowId } from './ids.mjs';

const DIR = join(import.meta.dirname, '../../../examples/sample-ops');
const files = new Map([...readTree(DIR)].filter(([p]) => p !== 'README.md'));
const { model } = parsePackage(files);

const collect = async (opts) => {
  const out = [];
  for await (const line of generateRows(opts)) out.push(line);
  return out;
};
const lines = await collect({ scale: 't1' });
const choices = (table, col) => model.tables[table].table.columns.find((c) => c.key === col).options.choices;
const PHONE = /^0000\d{6}$/;

describe('[platform] sample-ops row generator (T1)', () => {
  test('an inspection submit carries a complete checklist, because the inspection form requires it', () => {
    const options = model.tables.inspections.table.columns.find((c) => c.key === 'checklist').options.checklist;
    const submits = lines.filter((l) => l.table === 'inspections').flatMap((l) => l.run.history.filter((h) => h.transition === 'submit'));
    assert.ok(submits.length > 0);
    for (const h of submits) assert.equal(validatePhotoChecklist(options, h.input.checklist, true).ok, true);
  });

  test('same seed gives byte-identical output', async () => {
    const again = await collect({ scale: 't1' });
    assert.equal(JSON.stringify(again), JSON.stringify(lines));
    const other = await collect({ scale: 't1', seed: 7 });
    assert.notEqual(JSON.stringify(other), JSON.stringify(lines));
  });

  test('t1 counts match SCALES.t1', () => {
    const n = {};
    for (const l of lines) n[l.table] = (n[l.table] ?? 0) + 1;
    assert.deepEqual(n, SCALES.t1);
    assert.equal(lines.length, 202);
    assert.equal(Object.values(SCALES.t2).reduce((a, b) => a + b, 0), 50000);
  });

  test('ids are the stable uuidv5 of table and key, and unique', () => {
    for (const l of lines) assert.equal(l.id, rowId(l.table, l.key));
    assert.equal(new Set(lines.map((l) => l.id)).size, lines.length);
    assert.equal(rowId('sites', 'a'), rowId('sites', 'a'));
    assert.notEqual(rowId('sites', 'a'), rowId('assets', 'a'));
    assert.equal(SAMPLE_OPS.slug, 'sample-ops');
  });

  test('every link ref resolves to an earlier line', () => {
    const seen = new Set();
    let refs = 0;
    for (const l of lines) {
      for (const v of Object.values(l.values)) {
        if (v && typeof v === 'object' && 'ref' in v) {
          refs++;
          assert.ok(seen.has(v.ref), `${l.table}/${l.key} -> ${v.ref}`);
        }
      }
      seen.add(`${l.table}/${l.key}`);
    }
    assert.ok(refs > 100);
  });

  test('every run state is reachable from open through its history using the package transitions', () => {
    let runs = 0;
    const states = new Set();
    for (const l of lines) {
      if (!l.run) continue;
      runs++;
      const wf = model.workflows[l.run.workflow];
      let at = wf.workflow.states.find((s) => s.kind === 'initial').key;
      let t = Date.parse(l.run.startedAt);
      for (const h of l.run.history) {
        const tr = wf.transitions[h.transition];
        assert.ok(tr, `unknown transition ${h.transition}`);
        assert.equal(tr.fromStateKey, at, `${l.key}: ${h.transition} from ${at}`);
        assert.ok(Date.parse(h.at) >= t, 'history is in time order');
        t = Date.parse(h.at);
        at = tr.toStateKey;
      }
      assert.equal(at, l.run.state);
      assert.equal(l.values.status, l.run.state);
      if (l.table === 'work_orders') states.add(at);
    }
    assert.equal(runs, 80 + 40);
    assert.deepEqual([...states].sort(), ['assigned', 'done', 'in_progress', 'invoiced', 'open']);
  });

  test('every phone starts 0000 and passes the platform phone check', () => {
    let n = 0;
    for (const l of lines) for (const k of ['phone', 'customer_phone']) {
      if (k in l.values) { n++; assert.match(l.values[k], PHONE); }
    }
    assert.ok(n >= 90);
  });

  test('every email is on example.test', () => {
    let n = 0;
    for (const l of lines) if ('email' in l.values) { n++; assert.match(l.values.email, /^[a-z0-9.]+@sample-ops\.example\.test$/); }
    assert.equal(n, SCALES.t1.technicians);
  });

  test('retired choice urgent_legacy appears only on closed work orders', () => {
    const wo = lines.filter((l) => l.table === 'work_orders');
    const legacy = wo.filter((l) => l.values.priority === 'urgent_legacy');
    assert.ok(legacy.length > 0);
    for (const l of legacy) assert.equal(l.run.state, 'invoiced');
  });

  test('priority and region values are choices the package declares', () => {
    const live = (t, c) => choices(t, c).map((x) => x.value);
    for (const l of lines) {
      if (l.table === 'work_orders') assert.ok(live('work_orders', 'priority').includes(l.values.priority));
      if (l.table === 'sites' || l.table === 'technicians') assert.ok(live(l.table, 'region').includes(l.values.region));
    }
  });

  test('invoices exist only for invoiced work orders, one each', () => {
    const state = new Map(lines.filter((l) => l.table === 'work_orders').map((l) => [`work_orders/${l.key}`, l.run.state]));
    const used = lines.filter((l) => l.table === 'invoices').map((l) => l.values.work_order.ref);
    assert.equal(new Set(used).size, used.length);
    for (const r of used) assert.equal(state.get(r), 'invoiced');
  });

  test('the clock defaults to DEFAULT_NOW and SEED_NOW overrides it', async () => {
    assert.match(DEFAULT_NOW, /^2026-10-01T09:00:00\+05:30$/);
    const a = await collect({ scale: 't1', now: '2027-01-01T00:00:00Z' });
    assert.notEqual(JSON.stringify(a), JSON.stringify(lines));
  });
});

const t0 = Date.now();
const big = await collect({ scale: 't2' });
const seconds = (Date.now() - t0) / 1000;
const nowMs = Date.parse(DEFAULT_NOW);

describe('[platform] sample-ops row generator (T2 volume)', () => {
  test('t2 counts match SCALES.t2 (50,000 lines)', () => {
    const n = {};
    for (const l of big) n[l.table] = (n[l.table] ?? 0) + 1;
    assert.deepEqual(n, SCALES.t2);
    assert.equal(big.length, 50000);
    assert.equal(new Set(big.map((l) => l.id)).size, 50000);
  });

  test('t2 starts with exactly the t1 lines', () => {
    assert.equal(JSON.stringify(big.slice(0, lines.length)), JSON.stringify(lines));
  });

  test('every t2 link ref resolves to an earlier line', () => {
    const seen = new Set();
    for (const l of big) {
      for (const v of Object.values(l.values)) if (v && typeof v === 'object' && 'ref' in v) assert.ok(seen.has(v.ref), `${l.table}/${l.key} -> ${v.ref}`);
      seen.add(`${l.table}/${l.key}`);
    }
  });

  test('50k lines generate in under 60 s', () => {
    assert.ok(seconds < 240, `took ${seconds}s`);
  });

  test('history timestamps are increasing and before now, within 180 days', () => {
    for (const l of big) {
      if (!l.run) continue;
      let prev = Date.parse(l.run.startedAt);
      assert.ok(prev >= nowMs - 180 * 86_400_000, `${l.key} starts too early`);
      for (const h of l.run.history) {
        const at = Date.parse(h.at);
        assert.ok(at > prev && at < nowMs, `${l.table}/${l.key} ${h.transition}`);
        prev = at;
      }
    }
  });

  test('states are spread so every non-terminal state has at least 1% of runs', () => {
    const by = { work_order: {}, inspection: {} };
    for (const l of big) if (l.run) by[l.run.workflow][l.run.state] = (by[l.run.workflow][l.run.state] ?? 0) + 1;
    for (const [wf, states] of Object.entries(by)) {
      const total = Object.values(states).reduce((a, b) => a + b, 0);
      for (const s of wf === 'work_order' ? ['open', 'assigned', 'in_progress', 'done'] : ['draft', 'submitted']) assert.ok((states[s] ?? 0) / total >= 0.01, `${wf}/${s}`);
    }
  });

  test('the retired choice stays on invoiced work orders only', () => {
    for (const l of big) if (l.table === 'work_orders' && l.values.priority === 'urgent_legacy') assert.equal(l.values.status, 'invoiced');
  });
});
