import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadFixture, withLateFeeUses } from './__fixtures__/load.ts';
import type { PackageModel } from './model.ts';
import { parsePackage } from './parse.ts';
import { lintPackage } from './lint.ts';
import { buildRefGraph } from './refs.ts';

const model = (): PackageModel => withLateFeeUses(structuredClone(parsePackage(loadFixture()).model));
const has = (g: ReturnType<typeof buildRefGraph>, from: string, to: string, via?: string): boolean =>
  g.edges.some((e) => e.from === from && e.to === to && (via === undefined || e.via.startsWith(via)));

describe('[platform] reference graph', () => {
  it('refs: transition check {function: odo_check} yields edge workflow:car_handover → function:odo_check via transitions/hand_over.checks[0]', () => {
    // the fixture's transition is `receive`; the edge shape is the one the title names
    const g = buildRefGraph(model());
    const e = g.edges.find((x) => x.from === 'workflow:car_handover' && x.to === 'function:odo_check');
    assert.ok(e);
    assert.ok(e.via.startsWith('transitions/receive.checks[0]'), e.via);
    assert.equal(e.file, 'workflows/car_handover/transitions/receive.yaml');
  });

  it('refs: an environment schedule entry names an invoker the workflow has; a typo in the invoker or none at all is unresolved', () => {
    const unresolved = (entry: string): string[] => {
      const m = model();
      m.environments = { qa: { key: 'qa', schedules: [entry] } } as never;
      const g = buildRefGraph(m);
      return g.edges.filter((e) => e.from === 'environment:qa' && !g.nodes.has(e.to)).map((e) => `${e.file}#${e.at.join('.')} ${e.to}`);
    };
    const key = model().workflows.car_handover!.workflow.invokers[0]!.key;
    assert.deepEqual(unresolved(`workflow: car_handover.${key}`), []);
    assert.deepEqual(unresolved('workflow: car_handover.no_such'), ['environments/qa.yaml#schedules.0 invoker:car_handover.no_such']);
    assert.deepEqual(unresolved('workflow: car_handover'), ['environments/qa.yaml#schedules.0 invoker:car_handover']);
    // an unknown workflow is one finding, not two
    assert.deepEqual(unresolved('workflow: no_such.daily'), ['environments/qa.yaml#schedules.0 workflow:no_such']);
  });

  it('refs: usedBy(function:odo_check) lists every caller kind in the fixture', () => {
    const m = model();
    // add a caller of each other kind that can call a function
    const ref = { functionId: 'odo_check', versionId: null, bindings: [] };
    m.workflows.car_handover!.workflow.version.startChecks = [{ key: 'c', label: 'c', message: 'm', severity: 'block', function: ref }];
    m.workflows.car_handover!.workflow.emitters[0]!.transform = ref;
    m.inflows.crm_leads!.mapping.mapping[0]!.transform = ref as never;
    const g = buildRefGraph(m);
    assert.deepEqual(g.usedBy('function:odo_check'), ['inflow:crm_leads', 'workflow:car_handover']);
    const via = g.edges.filter((e) => e.to === 'function:odo_check').map((e) => e.via).sort();
    assert.deepEqual(via, ['mapping.mapping[0].transform.functionId', 'transitions/receive.checks[0].function.functionId', 'workflow.emitters[0].transform.functionId', 'workflow.version.startChecks[0].function.functionId']);
    assert.deepEqual(g.uses('inflow:crm_leads').filter((x) => x.startsWith('function:')), ['function:odo_check']);
  });

  it('refs: a fire_transition effect names a transition of the workflow bound to the effect table, not of its own workflow', () => {
    const m = model();
    // a second workflow, bound to fee_schemes, with the system-only transition the effect fires
    const own = m.workflows.car_handover!;
    const other = structuredClone(own);
    other.workflow.workflow.key = 'fee_scheme_review';
    other.workflow.bindings = [{ ...other.workflow.bindings[0]!, table: 'fee_schemes' }];
    other.transitions = { flag: { ...structuredClone(own.transitions.receive!), key: 'flag', systemOnly: true, commitEffects: [] } };
    m.workflows.fee_scheme_review = other;
    own.transitions.receive!.commitEffects = [{ key: 'flag_scheme', kind: 'fire_transition', table: 'fee_schemes', target: { lookup: { column: 'code', value: '{{row.code}}' } }, transitionKey: 'flag' }];
    const g = buildRefGraph(m);
    assert.ok(has(g, 'workflow:car_handover', 'transition:fee_scheme_review.flag', 'transitions/receive.commitEffects[0].transitionKey'));
    assert.equal(has(g, 'workflow:car_handover', 'transition:car_handover.flag'), false);
    assert.deepEqual(g.edges.filter((e) => e.from === 'workflow:car_handover' && e.to.startsWith('transition:') && !g.nodes.has(e.to)), []);
    // a key the target workflow does not have stays unresolved
    own.transitions.receive!.commitEffects[0]!.transitionKey = 'nope';
    const bad = buildRefGraph(m);
    assert.ok(bad.edges.some((e) => e.to === 'transition:fee_scheme_review.nope' && !bad.nodes.has(e.to)));
  });

  it('refs: a for_each effect reports the table and transitionKey of its inner effect', () => {
    const m = model();
    const own = m.workflows.car_handover!;
    const other = structuredClone(own);
    other.workflow.workflow.key = 'fee_scheme_review';
    other.workflow.bindings = [{ ...other.workflow.bindings[0]!, table: 'fee_schemes' }];
    other.transitions = { flag: { ...structuredClone(own.transitions.receive!), key: 'flag', systemOnly: true, commitEffects: [] } };
    m.workflows.fee_scheme_review = other;
    own.transitions.receive!.commitEffects = [
      { key: 'each', kind: 'for_each', table: '', over: 'transforms.plan.items', effect: { key: 'flag_each', kind: 'fire_transition', table: 'fee_schemes', target: { id: '{{item.id}}' }, transitionKey: 'flag', input: { note: '{{item.note}}' } } },
      { key: 'add', kind: 'for_each', table: '', over: 'transforms.plan.items', effect: { key: 'add_each', kind: 'create_row', table: 'fee_schemes', values: { daily_fee: '{{item.fee}}' } } },
    ];
    const g = buildRefGraph(m);
    assert.ok(has(g, 'workflow:car_handover', 'transition:fee_scheme_review.flag', 'transitions/receive.commitEffects[0].effect.transitionKey'));
    assert.ok(has(g, 'workflow:car_handover', 'table:fee_schemes', 'transitions/receive.commitEffects[0].effect.table'));
    assert.ok(has(g, 'workflow:car_handover', 'column:fee_schemes.daily_fee', 'transitions/receive.commitEffects[1].effect.values.daily_fee'));
    assert.equal(g.edges.some((e) => e.via.endsWith('commitEffects[0].table')), false, 'the for_each has no table of its own');
    assert.deepEqual(g.edges.filter((e) => e.from === 'workflow:car_handover' && !g.nodes.has(e.to)), []);
  });

  it('refs: with several workflows bound to the target table, a fire_transition key resolves in the one that defines it', () => {
    const m = model();
    const own = m.workflows.car_handover!;
    // a_first sorts before car_handover and is bound to the same table, without the key; car_handover defines `close`
    const first = structuredClone(own);
    first.workflow.workflow.key = 'a_first';
    first.workflow.emitters = [];
    first.workflow.timers = [];
    first.transitions = { receive: structuredClone(own.transitions.receive!) };
    m.workflows = { a_first: first, ...m.workflows }; // first in file order too
    own.transitions.receive!.commitEffects = [{ key: 'close_other', kind: 'fire_transition', table: 'car_handovers', target: { lookup: { column: 'code', value: 'x' } }, transitionKey: 'close' }];
    const g = buildRefGraph(m);
    assert.ok(has(g, 'workflow:car_handover', 'transition:car_handover.close', 'transitions/receive.commitEffects[0].transitionKey'));
    assert.equal(has(g, 'workflow:car_handover', 'transition:a_first.close'), false);
    // a key neither defines stays unresolved (against the first bound workflow)
    own.transitions.receive!.commitEffects[0]!.transitionKey = 'nope';
    const bad = buildRefGraph(m);
    assert.ok(bad.edges.some((e) => e.to === 'transition:a_first.nope' && !bad.nodes.has(e.to)));
  });

  it('refs: every reference of the fixture resolves, and the graph knows columns, rows, roles and operations', () => {
    const g = buildRefGraph(model());
    assert.deepEqual(g.edges.filter((e) => !g.nodes.has(e.to)), []);
    assert.ok(has(g, 'form:receive_form', 'column:car_handovers.odometer_out'));
    assert.ok(has(g, 'form:receive_form', 'operation:crm.search_lead'));
    assert.ok(has(g, 'workflow:car_handover', 'operation:crm.search_lead', 'transitions/receive.preCalls[0]'));
    assert.ok(has(g, 'workflow:car_handover', 'rule:late_fee', 'transitions/receive.transforms[0]'));
    assert.ok(has(g, 'workflow:car_handover', 'column:car_handovers.days_late', 'transitions/receive.transforms[0].inputs'));
    assert.ok(has(g, 'workflow:car_handover', 'role:hub_manager'));
    assert.ok(has(g, 'table:car_handovers', 'rule:late_fee', 'table.columns[3].calc.rule'));
    assert.ok(has(g, 'table:car_handovers', 'table:fee_schemes'));
    assert.ok(has(g, 'table:car_handovers', 'workflow:car_handover'));
    assert.ok(has(g, 'report:handovers_by_hub', 'column:car_handovers.hub'));
    assert.ok(has(g, 'inflow:crm_leads', 'column:car_handovers.reg_no'));
    assert.ok(has(g, 'view:car_handovers.pending', 'column:car_handovers.days_late'));
    assert.ok(has(g, 'tableAccess:car_handovers', 'role:driver'));
    assert.ok(has(g, 'accessTest:driver_cannot_read_phone', 'column:car_handovers.driver_phone'));
    assert.ok(has(g, 'environment:dev', 'operation:crm.search_lead'));
    assert.ok(g.nodes.has('rows:fee_schemes.slab_standard'));
    assert.ok(g.nodes.has('column:car_handovers.created_at'), 'system columns exist');
  });

  it('refs: a link cell of a config table is an edge to the linked row', () => {
    const m = model();
    m.tables.fee_schemes!.table.columns.push({ key: 'fallback', label: 'Fallback', position: 4, type: 'link', link: { table: 'fee_schemes', onDelete: 'restrict' } });
    m.tables.fee_schemes!.rows!.rows[0]!.fallback = 'slab_standard';
    const g = buildRefGraph(m);
    assert.deepEqual(g.usedBy('rows:fee_schemes.slab_standard'), ['rows:fee_schemes.slab_premium']);
  });

  it('refs: usedBy and uses are sorted and empty for an unknown id', () => {
    const g = buildRefGraph(model());
    assert.deepEqual(g.usedBy('function:nobody'), []);
    const used = g.uses('workflow:car_handover');
    assert.deepEqual(used, [...used].sort());
  });
  it('refs: a lookup binding by `id` is a read of the row itself and resolves; a column that does not exist is still refused', () => {
    const lint = (column: string, kind = 'lookup') => {
      const m = model();
      const fields = m.forms.receive_form!.sections[0]!.fields as unknown as Record<string, unknown>[];
      fields[1]!.rules = { function: { functionId: 'odo_check', versionId: null, bindings: [{ name: 'p', kind, table: 'car_handovers', column, expr: '{{row.reg_no}}' }] } };
      return lintPackage(m).filter((x) => x.code === 'unresolved_ref' && x.message.includes('car_handovers.'));
    };
    assert.deepEqual(lint('id'), []);
    assert.equal(lint('no_such_column').length, 1);
    assert.equal(lint('id', 'query').length, 1, 'only a lookup binding reads by id');
  });
});
