import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadFixture } from './__fixtures__/load.ts';
import { diffPackages, renameHash } from './diff.ts';
import type { PackageModel } from './model.ts';
import { parsePackage } from './parse.ts';
import { renderPackage } from './render.ts';

const base = (): PackageModel => parsePackage(loadFixture()).model;
const none = { appliedRenames: new Set<string>() };

describe('[platform] diffPackages', () => {
  it('identical models diff to []', () => {
    assert.deepEqual(diffPackages(base(), base(), none), []);
  });

  it('a connector switched off is one change on its enabled field; a file without the key means on', () => {
    const cur = base();
    const off = base();
    off.connectors['crm']!.connector.enabled = false;
    const ch = diffPackages(cur, off, none);
    assert.equal(ch.length, 1);
    assert.equal(ch[0]!.id, 'connector:crm');
    assert.deepEqual(ch[0]!.fields?.map((f) => f.path), ['enabled']);
    assert.deepEqual(diffPackages(off, cur, none).map((c) => c.id), ['connector:crm']);
    const explicitOn = base();
    explicitOn.connectors['crm']!.connector.enabled = true;
    assert.deepEqual(diffPackages(cur, explicitOn, none), []);
  });

  it('a journal rename not yet applied becomes one rename change, not remove+add', () => {
    const cur = base();
    const des = base();
    const t = cur.tables['car_handovers']!.table;
    const i = t.columns.findIndex((c) => c.key === 'reg_no');
    t.columns[i] = { ...t.columns[i]!, key: 'reg' };
    const ch = diffPackages(cur, des, none);
    assert.equal(ch.length, 1);
    assert.equal(ch[0]!.op, 'rename');
    assert.equal(ch[0]!.id, 'column:car_handovers.reg_no');
    assert.equal(ch[0]!.fromKey, 'car_handovers.reg');
    assert.equal(ch.some((c) => c.op === 'add' || c.op === 'remove'), false);
  });

  it('a journal rename already applied (hash in appliedRenames) is ignored', () => {
    const cur = base();
    const des = base();
    const t = cur.tables['car_handovers']!.table;
    const i = t.columns.findIndex((c) => c.key === 'reg_no');
    t.columns[i] = { ...t.columns[i]!, key: 'reg' };
    const h = renameHash({ kind: 'column', from: 'car_handovers.reg', to: 'car_handovers.reg_no' });
    const ch = diffPackages(cur, des, { appliedRenames: new Set([h]) });
    assert.deepEqual(ch.map((c) => `${c.op}:${c.id}`), ['remove:column:car_handovers.reg', 'add:column:car_handovers.reg_no']);
  });

  it('a changed transition file yields one change on workflow:<key> with field paths', () => {
    const des = base();
    const tr = des.workflows['car_handover']!.transitions['receive']!;
    des.workflows['car_handover']!.transitions['receive'] = { ...tr, name: 'Receive it' };
    const ch = diffPackages(base(), des, none);
    assert.equal(ch.length, 1);
    assert.equal(ch[0]!.id, 'workflow:car_handover');
    assert.equal(ch[0]!.op, 'change');
    assert.deepEqual(ch[0]!.fields!.map((f) => f.path), ['transitions.receive.name']);
  });

  it('a role member scope change is a field change on the role, and the scope survives render and parse', () => {
    const des = base();
    des.roles['hub_manager']!.memberScope = 'reports_to';
    const ch = diffPackages(base(), des, none);
    assert.equal(ch.length, 1);
    assert.equal(ch[0]!.id, 'role:hub_manager');
    assert.ok(ch[0]!.fields?.some((f) => f.path === 'memberScope'));
    const again = parsePackage(renderPackage(des)).model;
    assert.equal(again.roles['hub_manager']!.memberScope, 'reports_to');
    assert.deepEqual(diffPackages(des, again, none), []);
  });

  it('config rows diff by row key and carry no cell values', () => {
    const des = base();
    const rows = des.tables['fee_schemes']!.rows!.rows;
    rows[0]!['daily_fee'] = 31337;
    rows.push({ scheme: 'slab_new', daily_fee: 777001, grace_days: 2 });
    const removed = rows.splice(1, 1)[0]!;
    const ch = diffPackages(base(), des, none);
    assert.equal(ch.length, 1);
    assert.equal(ch[0]!.id, 'rows:fee_schemes');
    assert.deepEqual(ch[0]!.rows, { added: ['slab_new'], changed: ['slab_premium'], removed: [String(removed['scheme'])] });
    const json = JSON.stringify(ch);
    assert.equal(json.includes('31337'), false);
    assert.equal(json.includes('777001'), false);
    assert.equal(ch[0]!.fields, undefined);
  });

  it('add and remove of whole objects', () => {
    const des = base();
    des.functions['new_fn'] = structuredClone(des.functions['odo_check']!);
    delete des.forms[Object.keys(des.forms)[0]!];
    const ch = diffPackages(base(), des, none);
    assert.deepEqual(ch.map((c) => c.op).sort(), ['add', 'remove']);
    assert.equal(ch.find((c) => c.op === 'add')!.id, 'function:new_fn');
  });

  it('function code change is a field path on the function', () => {
    const des = base();
    des.functions['odo_check']!.code += '// x\n';
    const ch = diffPackages(base(), des, none);
    assert.deepEqual(ch.map((c) => [c.id, c.fields!.map((f) => f.path)]), [['function:odo_check', ['code']]]);
  });

  it('a transition rename folds into the workflow change with a marker', () => {
    const cur = base();
    const des = base();
    const w = cur.workflows['car_handover']!;
    w.transitions['recv'] = { ...w.transitions['receive']!, key: 'recv' };
    delete w.transitions['receive'];
    des.renames = [{ kind: 'transition', from: 'car_handover.recv', to: 'car_handover.receive' }];
    const ch = diffPackages(cur, des, none);
    assert.equal(ch.length, 1);
    assert.deepEqual(ch[0]!.fields!.map((f) => f.path), ['renames.transition.recv']);
  });

  it('a table rename carries its columns and rows, and chains apply in journal order', () => {
    const cur = base();
    const des = base();
    const mv = (k: string, to: string) => {
      const b = cur.tables[k]!;
      cur.tables[to] = { ...b, table: { ...b.table, key: to } };
      delete cur.tables[k];
    };
    mv('fee_schemes', 'fees_a');
    des.renames = [{ kind: 'table', from: 'fees_a', to: 'fees_b' }, { kind: 'table', from: 'fees_b', to: 'fee_schemes' }];
    const ch = diffPackages(cur, des, none);
    const t = ch.filter((c) => c.kind === 'table');
    assert.equal(t.length, 1);
    assert.equal(t[0]!.fromKey, 'fees_a');
    assert.equal(ch.some((c) => c.op === 'remove' || c.op === 'add'), false);
  });

  it('stale rename entries are ignored', () => {
    const des = base();
    des.renames = [{ kind: 'table', from: 'ghost', to: 'phantom' }];
    assert.deepEqual(diffPackages(base(), des, none), []);
  });

  it('is deterministic and independent of key insertion order', () => {
    const des = base();
    des.functions['zz'] = structuredClone(des.functions['odo_check']!);
    des.roles = Object.fromEntries(Object.entries(des.roles).reverse());
    const shuffled = { ...des, tables: Object.fromEntries(Object.entries(des.tables).reverse()), functions: Object.fromEntries(Object.entries(des.functions).reverse()) };
    const a = diffPackages(base(), des, none);
    assert.deepEqual(diffPackages(base(), des, none), a);
    assert.deepEqual(diffPackages(base(), shuffled, none), a);
  });

  it('renameHash is stable and distinguishes entries', () => {
    const e = { kind: 'column', from: 'a.b', to: 'a.c' } as const;
    assert.equal(renameHash(e), renameHash({ ...e }));
    assert.match(renameHash(e), /^[0-9a-f]{64}$/);
    assert.notEqual(renameHash(e), renameHash({ ...e, kind: 'table' }));
    assert.notEqual(renameHash({ kind: 'table', from: 'ab', to: 'c' }), renameHash({ kind: 'table', from: 'a', to: 'bc' }));
  });
});

const renameTable = (m: PackageModel, from: string, to: string): void => {
  const b = m.tables[from]!;
  m.tables[to] = { ...b, table: { ...b.table, key: to } };
  delete m.tables[from];
};
const renameColumn = (m: PackageModel, t: string, from: string, to: string): void => {
  const cols = m.tables[t]!.table.columns;
  const i = cols.findIndex((c) => c.key === from);
  cols[i] = { ...cols[i]!, key: to };
};
const renameWorkflow = (m: PackageModel, from: string, to: string): void => {
  const w = m.workflows[from]!;
  m.workflows[to] = { ...w, workflow: { ...w.workflow, workflow: { ...w.workflow.workflow, key: to } } };
  delete m.workflows[from];
};
const renameState = (m: PackageModel, wf: string, from: string, to: string): void => {
  const s = m.workflows[wf]!.workflow.states;
  s[s.findIndex((x) => x.key === from)]!.key = to;
};
const summary = (l: ReturnType<typeof diffPackages>) => l.map((c) => `${c.op}:${c.id}${c.fromKey ? `<-${c.fromKey}` : ''}`);

describe('[platform] diffPackages renames and rows (review fixes)', () => {
  it('child renamed before its parent: column then table gives rename table + rename column', () => {
    const cur = base();
    const des = base();
    renameTable(cur, 'fee_schemes', 'fa');
    renameColumn(cur, 'fa', 'daily_fee', 'fee');
    des.renames = [{ kind: 'column', from: 'fa.fee', to: 'fa.daily_fee' }, { kind: 'table', from: 'fa', to: 'fee_schemes' }];
    const ch = diffPackages(cur, des, none);
    const rel = ch.filter((c) => c.kind === 'table' || c.kind === 'column');
    assert.deepEqual(summary(rel), ['rename:column:fee_schemes.daily_fee<-fa.fee', 'rename:table:fee_schemes<-fa']);
    assert.ok(rel.every((c) => !c.fields || c.fields.length === 0));
    assert.equal(ch.some((c) => c.op === 'add' || c.op === 'remove'), false);
  });

  it('two columns that trade keys (a -> tmp, b -> a, tmp -> b) pair as two renames', () => {
    const cur = base();
    const des = base();
    // the two keys trade places in the desired package; the journal goes through a key nobody holds
    renameColumn(des, 'fee_schemes', 'daily_fee', 'tmp_fee');
    renameColumn(des, 'fee_schemes', 'grace_days', 'daily_fee');
    renameColumn(des, 'fee_schemes', 'tmp_fee', 'grace_days');
    des.renames = [
      { kind: 'column', from: 'fee_schemes.daily_fee', to: 'fee_schemes.tmp_fee' },
      { kind: 'column', from: 'fee_schemes.grace_days', to: 'fee_schemes.daily_fee' },
      { kind: 'column', from: 'fee_schemes.tmp_fee', to: 'fee_schemes.grace_days' },
    ];
    const rel = diffPackages(cur, des, none).filter((c) => c.kind === 'column' && c.op === 'rename');
    assert.deepEqual(summary(rel), ['rename:column:fee_schemes.daily_fee<-fee_schemes.grace_days', 'rename:column:fee_schemes.grace_days<-fee_schemes.daily_fee']);
  });

  it('state renamed before its workflow: workflow rename carries the state marker', () => {
    const cur = base();
    const des = base();
    renameWorkflow(cur, 'car_handover', 'wf_old');
    renameState(cur, 'wf_old', 'closed', 'done');
    des.renames = [{ kind: 'state', from: 'wf_old.done', to: 'wf_old.closed' }, { kind: 'workflow', from: 'wf_old', to: 'car_handover' }];
    const ch = diffPackages(cur, des, none);
    assert.deepEqual(summary(ch), ['rename:workflow:car_handover<-wf_old']);
    assert.deepEqual(ch[0]!.fields, [{ path: 'renames.state.done', before: 'done', after: 'closed' }]);
  });

  it('operation renamed before its connector', () => {
    const cur = base();
    const des = base();
    const c = cur.connectors['crm']!;
    cur.connectors['crm_old'] = { ...c, connector: { ...c.connector, key: 'crm_old' }, operations: { find: { ...c.operations['search_lead']!, key: 'find' } } };
    delete cur.connectors['crm'];
    des.renames = [{ kind: 'operation', from: 'crm_old.find', to: 'crm_old.search_lead' }, { kind: 'connector', from: 'crm_old', to: 'crm' }];
    const ch = diffPackages(cur, des, none);
    assert.deepEqual(summary(ch), ['rename:connector:crm<-crm_old']);
    assert.deepEqual(ch[0]!.fields, [{ path: 'renames.operation.find', before: 'find', after: 'search_lead' }]);
  });

  it('state and transition chains emit one marker from the original to the final name', () => {
    const cur = base();
    const des = base();
    renameState(cur, 'car_handover', 'closed', 'old1');
    des.renames = [{ kind: 'state', from: 'car_handover.old1', to: 'car_handover.mid' }, { kind: 'state', from: 'car_handover.mid', to: 'car_handover.closed' }];
    const ch = diffPackages(cur, des, none);
    assert.deepEqual(ch.map((c) => c.fields), [[{ path: 'renames.state.old1', before: 'old1', after: 'closed' }]]);
    const cur2 = base();
    const w = cur2.workflows['car_handover']!;
    w.transitions['t1'] = { ...w.transitions['close']!, key: 't1' };
    delete w.transitions['close'];
    des.renames = [{ kind: 'transition', from: 'car_handover.t1', to: 'car_handover.t2' }, { kind: 'transition', from: 'car_handover.t2', to: 'car_handover.close' }];
    const des2 = base();
    des2.renames = des.renames;
    const ch2 = diffPackages(cur2, des2, none);
    assert.deepEqual(ch2.map((c) => c.fields), [[{ path: 'renames.transition.t1', before: 't1', after: 'close' }]]);
  });

  it('rename only has no fields (no spurious key diff); rename plus content change lists only the content fields', () => {
    const cur = base();
    renameColumn(cur, 'car_handovers', 'reg_no', 'reg');
    const only = diffPackages(cur, base(), none);
    assert.equal(only[0]!.op, 'rename');
    assert.ok(!only[0]!.fields || only[0]!.fields.length === 0);
    const des = base();
    des.tables['car_handovers']!.table.columns.find((c) => c.key === 'reg_no')!.label = 'Reg no';
    const both = diffPackages(cur, des, none);
    assert.equal(both[0]!.op, 'rename');
    assert.deepEqual(both[0]!.fields!.map((f) => f.path), ['label']);
  });

  it('a dead-end chain leaves no phantom removes', () => {
    const cur = base();
    renameTable(cur, 'fee_schemes', 'fa');
    const des = base();
    des.renames = [{ kind: 'table', from: 'fa', to: 'fb' }, { kind: 'table', from: 'fb', to: 'zzz' }];
    const ch = diffPackages(cur, des, none);
    assert.ok(ch.every((c) => !c.id.endsWith(':fb') && !c.id.includes(':fb.')));
    assert.ok(ch.some((c) => c.id === 'table:fa' && c.op === 'remove'));
    assert.ok(ch.some((c) => c.id === 'table:fee_schemes' && c.op === 'add'));
  });

  it('from == to and to-exists-in-current are ignored', () => {
    const des = base();
    des.renames = [{ kind: 'role', from: 'driver', to: 'driver' }];
    assert.deepEqual(diffPackages(base(), des, none), []);
    const cur = base();
    delete des.roles['hub_manager'];
    des.renames = [{ kind: 'role', from: 'hub_manager', to: 'driver' }];
    assert.deepEqual(summary(diffPackages(cur, des, none)), ['remove:role:hub_manager']);
  });

  /** A package pair with `n` pending renames: half a chain of roles (the first becomes the last) and half renames of tables that are not there. */
  const renamesCase = (n: number): { cur: PackageModel; des: PackageModel } => {
    const cur = base();
    const des = base();
    const half = n / 2;
    cur.roles['r0'] = { ...cur.roles['driver']!, key: 'r0' };
    des.roles[`r${half}`] = { ...cur.roles['driver']!, key: `r${half}` };
    const list: PackageModel['renames'] = [];
    for (let i = 0; i < half; i++) list.push({ kind: 'role', from: `r${i}`, to: `r${i + 1}` });
    for (let i = 0; i < half; i++) list.push({ kind: 'table', from: `ghost${i}`, to: `phantom${i}` });
    des.renames = list;
    return { cur, des };
  };
  /**
   * The fastest of each case over `rounds` runs, in ms of THIS THREAD's CPU time, the cases timed in turns (small, large, small, ...). Wall-clock
   * time counted the waits of a busy runner: on 11 Dec the large case was 3.5 times its idle time on all 9 runs while the small one was not
   * slowed, and the ratio read 172 for a diff that is linear (wb#1031 unit, main 9 Dec read 119). The thread's CPU time leaves the waits out:
   * on a Mac with 20 busy processes on 10 cores it read 51 to 62 for this diff and 186 to 225 with a `renames.indexOf` per rename added, where
   * wall-clock time read 86 and 40. A stall only ever adds time, so the minimum drops it; a quadratic diff is slower on every run, so the
   * minimum still shows it.
   */
  const fastestMs = (cases: { cur: PackageModel; des: PackageModel }[], rounds = 9): number[] => {
    const times = cases.map(() => [] as number[]);
    for (let r = 0; r < rounds; r++) {
      cases.forEach((c, k) => {
        const t0 = process.threadCpuUsage();
        diffPackages(c.cur, c.des, none);
        const d = process.threadCpuUsage(t0);
        times[k]!.push((d.user + d.system) / 1000);
      });
    }
    return times.map((t) => Math.min(...t));
  };

  it('pending renames are applied in time that grows in proportion, not by the square', () => {
    const big = renamesCase(80000);
    const ch = diffPackages(big.cur, big.des, none);
    assert.ok(ch.some((c) => c.op === 'rename' && c.fromKey === 'r0' && c.key === 'r40000'));
    // 80000 renames against 2000 (forty times as many): a diff that does work in proportion reads about 50 on an idle box (each call has a fixed cost
    // too; 51 to 53 measured), a walk of every rename for every rename more: a native `renames.indexOf` per rename read 187 here (and only 59 at 40000
    // against 2000, which is why the gap is this wide). 110 sits between. There is no absolute bound: it only measured the host's load (3.6 s on a busy
    // runner), the ratio of the fastest runs (in thread CPU time, see fastestMs) is the guard.
    const [small, large] = fastestMs([renamesCase(2000), big]) as [number, number];
    assert.ok(large / Math.max(small, 2) < 110, `80000 renames took ${large}ms against ${small}ms for 2000 (fastest of 9, thread CPU time)`);
  });

  it('rows: no rowKey, duplicate keys and a missing key throw without leaking values', () => {
    const noKey = base();
    noKey.tables['fee_schemes']!.table.rowKey = undefined;
    assert.throws(() => diffPackages(noKey, noKey, none), (e: Error) => /fee_schemes/.test(e.message) && !/900|slab_premium/.test(e.message) && (e as { code?: string }).code === 'row_key_column_missing');
    const dup = base();
    dup.tables['fee_schemes']!.rows!.rows.push({ ...dup.tables['fee_schemes']!.rows!.rows[0]! });
    assert.throws(() => diffPackages(base(), dup, none), (e: Error) => /fee_schemes/.test(e.message) && /duplicate/.test(e.message) && !/900/.test(e.message) && (e as { code?: string }).code === 'row_key_duplicate');
    const missing = base();
    delete missing.tables['fee_schemes']!.rows!.rows[0]!['scheme'];
    assert.throws(() => diffPackages(base(), missing, none), (e: Error) => /fee_schemes/.test(e.message) && /key/.test(e.message) && (e as { code?: string }).code === 'row_key_missing');
  });

  it('a rows file added or removed whole reports row keys', () => {
    const cur = base();
    delete cur.tables['fee_schemes']!.rows;
    const add = diffPackages(cur, base(), none);
    assert.equal(add.length, 1);
    assert.equal(add[0]!.op, 'add');
    assert.deepEqual(add[0]!.rows, { added: ['slab_premium', 'slab_standard'], changed: [], removed: [] });
    const rem = diffPackages(base(), cur, none);
    assert.equal(rem[0]!.op, 'remove');
    assert.deepEqual(rem[0]!.rows, { added: [], changed: [], removed: ['slab_premium', 'slab_standard'] });
  });

  it('settings, tableAccess and view changes carry no row cell values', () => {
    const des = base();
    des.tables['fee_schemes']!.rows!.rows[0]!['daily_fee'] = 424242;
    des.settings = { ...des.settings, timezone: 'Asia/Dubai' };
    des.tables['car_handovers']!.views['pending']!.name = 'Pending 2';
    des.tables['fee_schemes']!.access.grants = [];
    const ch = diffPackages(base(), des, none);
    for (const c of ch.filter((x) => x.kind !== 'rows')) assert.equal(JSON.stringify(c).includes('424242'), false);
    assert.ok(ch.some((c) => c.kind === 'settings') && ch.some((c) => c.kind === 'view') && ch.some((c) => c.kind === 'tableAccess'));
  });
});

describe('[platform] diffPackages omitted', () => {
  const withFn = (): PackageModel => {
    const m = base();
    m.functions['hidden_fn'] = structuredClone(m.functions['odo_check']!);
    return m;
  };
  const om = (kind: string, key: string, reason = 'unpublished') => ({ kind, key, reason });

  it('omitted and desired-only yields one blocked add with a stable reason', () => {
    const ch = diffPackages(base(), withFn(), { ...none, omitted: [om('function', 'hidden_fn')] });
    assert.equal(ch.length, 1);
    assert.deepEqual(ch[0], { op: 'add', id: 'function:hidden_fn', kind: 'function', key: 'hidden_fn', blocked: { reason: 'server_omitted_unpublished' } });
  });

  it('without the omitted list the same object is a plain add', () => {
    const ch = diffPackages(base(), withFn(), none);
    assert.equal(ch.length, 1);
    assert.equal('blocked' in ch[0]!, false);
  });

  it('an omitted entry whose object exists in current diffs normally, with no blocked flag', () => {
    const cur = withFn();
    const des = withFn();
    des.functions['hidden_fn']!.code += '\n// edit\n';
    const ch = diffPackages(cur, des, { ...none, omitted: [om('function', 'hidden_fn')] });
    assert.equal(ch.length, 1);
    assert.equal(ch[0]!.op, 'change');
    assert.equal('blocked' in ch[0]!, false);
  });

  it('an omitted entry whose object is not in desired produces nothing', () => {
    assert.deepEqual(diffPackages(base(), base(), { ...none, omitted: [om('function', 'hidden_fn'), om('form', 'gone', 'archived')] }), []);
  });

  it('an unmapped kind is ignored, and an unrelated omitted list leaves identical models at []', () => {
    const ch = diffPackages(base(), withFn(), { ...none, omitted: [om('mystery', 'hidden_fn')] });
    assert.equal(ch.length, 1);
    assert.equal('blocked' in ch[0]!, false);
    assert.deepEqual(diffPackages(base(), base(), { ...none, omitted: [om('report', 'x', 'key_form'), om('connection', 'y', 'no_sync')] }), []);
  });

  it('a connection omitted for no_sync is a different namespace: an inflow sharing its key is not blocked', () => {
    const des = base();
    const [k] = Object.keys(des.inflows);
    const cur = base();
    delete cur.inflows[k!];
    const ch = diffPackages(cur, des, { ...none, omitted: [om('connection', k!, 'no_sync')] });
    assert.equal(ch.length, 1);
    assert.equal(ch[0]!.op, 'add');
    assert.equal('blocked' in ch[0]!, false);
  });

  it('is deterministic regardless of the omitted order, including duplicate ids', () => {
    const a = [om('function', 'hidden_fn', 'unpublished'), om('function', 'hidden_fn', 'key_form'), om('form', 'z', 'archived')];
    const x = diffPackages(base(), withFn(), { ...none, omitted: a });
    const y = diffPackages(base(), withFn(), { ...none, omitted: [...a].reverse() });
    assert.deepEqual(x, y);
    assert.equal(x[0]!.blocked?.reason, 'server_omitted_key_form');
  });

  it('a blocked change never carries fields or row values', () => {
    const ch = diffPackages(base(), withFn(), { ...none, omitted: [om('function', 'hidden_fn')] });
    assert.equal('fields' in ch[0]!, false);
    assert.equal('rows' in ch[0]!, false);
    assert.equal(JSON.stringify(ch).includes('before'), false);
  });

  it('orderChanges keeps blocked changes in their rank position and does not alter the flag', async () => {
    const { orderChanges } = await import('./order.ts');
    const ch = diffPackages(base(), withFn(), { ...none, omitted: [om('function', 'hidden_fn')] });
    const extra = { op: 'add' as const, id: 'role:r', kind: 'role' as const, key: 'r' };
    const wf = { op: 'change' as const, id: 'workflow:w', kind: 'workflow' as const, key: 'w' };
    const out = orderChanges([wf, ch[0]!, extra]);
    assert.deepEqual(out.map((c) => c.id), ['role:r', 'function:hidden_fn', 'workflow:w']);
    assert.equal(out[1]!.blocked?.reason, 'server_omitted_unpublished');
  });

  describe('renames and omitted', () => {
    const rekey = (m: PackageModel, from: string, to: string): void => {
      const f = structuredClone(m.functions[from]!);
      f.meta = { ...f.meta, key: to };
      m.functions[to] = f;
      delete m.functions[from];
    };
    const om2 = (key: string, reason = 'unpublished') => ({ kind: 'function', key, reason });

    it('a rename INTO an omitted key is a blocked rename', () => {
      const des = base();
      rekey(des, 'odo_check', 'hidden');
      des.renames = [{ kind: 'function', from: 'odo_check', to: 'hidden' }];
      const ch = diffPackages(base(), des, { ...none, omitted: [om2('hidden')] });
      assert.equal(ch.length, 1);
      assert.equal(ch[0]!.op, 'rename');
      assert.equal(ch[0]!.fromKey, 'odo_check');
      assert.equal(ch[0]!.blocked?.reason, 'server_omitted_unpublished');
      assert.equal('blocked' in diffPackages(base(), des, none)[0]!, false);
    });

    it('a rename whose SOURCE is omitted blocks the target add with the source reason', () => {
      const des = withFn();
      rekey(des, 'hidden_fn', 'newk');
      des.renames = [{ kind: 'function', from: 'hidden_fn', to: 'newk' }];
      const ch = diffPackages(base(), des, { ...none, omitted: [om2('hidden_fn', 'key_form')] });
      assert.equal(ch.length, 1);
      assert.equal(ch[0]!.op, 'add');
      assert.equal(ch[0]!.id, 'function:newk');
      assert.equal(ch[0]!.blocked?.reason, 'server_omitted_key_form');
    });

    it('a chain a -> b -> c is blocked when the middle step b is omitted', () => {
      const des = base();
      rekey(des, 'odo_check', 'c');
      des.renames = [{ kind: 'function', from: 'odo_check', to: 'b' }, { kind: 'function', from: 'b', to: 'c' }];
      const ch = diffPackages(base(), des, { ...none, omitted: [om2('b', 'archived')] });
      assert.equal(ch.length, 1);
      assert.equal(ch[0]!.op, 'rename');
      assert.equal(ch[0]!.fromKey, 'odo_check');
      assert.equal(ch[0]!.blocked?.reason, 'server_omitted_archived');
    });

    it('an omitted unrelated key does not block a plain rename', () => {
      const des = base();
      rekey(des, 'odo_check', 'fine');
      des.renames = [{ kind: 'function', from: 'odo_check', to: 'fine' }];
      const ch = diffPackages(base(), des, { ...none, omitted: [om2('other')] });
      assert.equal(ch.length, 1);
      assert.equal('blocked' in ch[0]!, false);
    });
  });
});
