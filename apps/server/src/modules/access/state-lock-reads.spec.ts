import type { NamedCheck, TransitionDTO } from '@wb/types';
import { stateLockReadProblems, stateLockWriteBackProblems } from './state-lock-reads';

const fn = (kinds: string[]) => ({ functionId: 'f', versionId: null, bindings: kinds.map((kind, i) => ({ name: `b${i}`, kind })) });
const t = (over: Record<string, unknown>) =>
  ({ key: 'approve', fromStateKey: 'review', readAs: 'actor', checks: [], transforms: [], ...over }) as unknown as TransitionDTO;
const hidden = new Map([['review', new Set(['price', 'total'])]]);

describe('[access] stateLockReadProblems (D12)', () => {
  it('warns on a function check that reads the row, naming the check, the transition, the columns and the state', () => {
    const [p, ...rest] = stateLockReadProblems([t({ checks: [{ key: 'margin', label: '', message: '', severity: 'block', function: fn(['row']) }] })], hidden);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ level: 'warning', code: 'state_lock_hides_read', path: 'transitions.approve.checks.margin' });
    expect(p!.message).toContain("check 'margin'");
    expect(p!.message).toContain("'approve'");
    expect(p!.message).toContain('price, total');
    expect(p!.message).toContain("'review'");
    expect(p!.message).toContain('read_as: workflow');
  });

  it('says a transform would write from that', () => {
    const [p] = stateLockReadProblems([t({ transforms: [{ key: 'tax', function: fn(['row']), map: {} }] })], hidden);
    expect(p!.path).toBe('transitions.approve.transforms.tax');
    expect(p!.message).toContain('writes its output from that');
  });

  it('[security] warns that a read_as: workflow function transform can copy a hidden column where members read it', () => {
    const [p, ...rest] = stateLockReadProblems([t({ readAs: 'workflow', transforms: [{ key: 'tax', function: fn(['row']), map: {} }] })], hidden);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ level: 'warning', code: 'state_lock_transform_copy', path: 'transitions.approve.transforms.tax' });
    expect(p!.message).toContain('price, total');
    // no row binding or a state that hides nothing: silent
    expect(stateLockReadProblems([t({ readAs: 'workflow', transforms: [{ key: 'tax', function: fn(['actor']), map: {} }] })], hidden)).toEqual([]);
    // a column hidden in ANY state counts: the copy lands in a column readable in every state, whatever state the transition leaves
    const fromOther = stateLockReadProblems([t({ readAs: 'workflow', fromStateKey: 'other', transforms: [{ key: 'tax', function: fn(['row']), map: {} }] })], hidden);
    expect(fromOther.map((p) => p.code)).toEqual(['state_lock_transform_copy']);
    expect(fromOther[0]!.message).toContain('price, total');
    expect(stateLockReadProblems([t({ readAs: 'workflow', fromStateKey: 'other', transforms: [{ key: 'tax', function: fn(['row']), map: {} }] })], new Map())).toEqual([]);
  });

  it('is silent with read_as: workflow, with no row binding, for a rule check, a rule transform, and a state that hides nothing', () => {
    const check = { key: 'c', label: '', message: '', severity: 'block', function: fn(['row']) };
    expect(stateLockReadProblems([t({ readAs: 'workflow', checks: [check] })], hidden)).toEqual([]);
    expect(stateLockReadProblems([t({ checks: [{ ...check, function: fn(['actor', 'run']) }] })], hidden)).toEqual([]);
    expect(stateLockReadProblems([t({ checks: [{ key: 'r', label: '', message: '', severity: 'block', rule: { '==': [1, 1] } }], transforms: [{ key: 'x', rule: 'r', inputs: {}, map: {} }] })], hidden)).toEqual([]);
    expect(stateLockReadProblems([t({ fromStateKey: 'draft', checks: [check] })], hidden)).toEqual([]);
  });

  const check = (bindings: Record<string, unknown>[]): NamedCheck => ({ key: 'c', label: '', message: '', severity: 'block', function: { functionId: 'f', versionId: null, bindings: bindings as NamedCheck['function'] extends infer F ? (F extends { bindings: infer B } ? B : never) : never } });

  it('warns on a lookup or query binding whose expression is {{row.col}} (the same test as the form warning)', () => {
    const lookup = check([{ name: 'x', kind: 'lookup', table: 'orders', expr: '{{row.price}}' }]);
    expect(stateLockReadProblems([t({ checks: [lookup] })], hidden)).toHaveLength(1);
    expect(stateLockReadProblems([t({ checks: [check([{ name: 'x', kind: 'lookup', table: 'orders', expr: 'arrow.price' }])] })], hidden)).toEqual([]);
  });

  it('treats a transition with no from-state as every state, naming the columns of all of them', () => {
    const two = new Map([['review', new Set(['price'])], ['done', new Set(['total'])]]);
    const [p] = stateLockReadProblems([t({ fromStateKey: null, checks: [check([{ name: 'r', kind: 'row' }])] })], two);
    expect(p!.message).toContain('price, total');
    expect(p!.message).toContain('from any state');
  });

  it("warns for columns another workflow on the table hides in some state", () => {
    const out = stateLockReadProblems([t({ fromStateKey: 'draft', checks: [check([{ name: 'r', kind: 'row' }])] })], hidden, { elsewhere: new Map([['other_state', new Set(['cost'])]]) });
    expect(out).toHaveLength(1);
    expect(out[0]!.message).toContain("state 'other_state' of another workflow");
    expect(out[0]!.message).toContain('cost');
  });

  it('read_as: workflow stays silent even with another workflow hiding a column', () => {
    expect(stateLockReadProblems([t({ readAs: 'workflow', checks: [check([{ name: 'r', kind: 'row' }])] })], hidden, { elsewhere: new Map([['other_state', new Set(['cost'])]]) })).toEqual([]);
  });

  it('warns on a start check that reads the row (it reads as the starter), and not on one that does not', () => {
    const out = stateLockReadProblems([], hidden, { startChecks: [{ path: 'binding.startChecks', checks: [check([{ name: 'r', kind: 'row' }]), { ...check([{ name: 'a', kind: 'actor' }]), key: 'other' }] }] });
    expect(out.map((p) => p.path)).toEqual(['binding.startChecks.c']);
    expect(out[0]!.message).toContain("state 'review'");
  });
});

describe('[access] stateLockWriteBackProblems (ACCESS-LOCK-HIDDEN-WORKFLOW-TRANSFORM-COPY, connector write-back)', () => {
  const wf = (kinds: string[]) => ({ functionId: 'f', versionId: null, bindings: kinds.map((kind, i) => ({ name: `b${i}`, kind })) });
  const em = (over: Record<string, unknown>) =>
    ({ id: 'e1', target: 'connector', enabled: true, payloadMapping: {}, writeBack: { 'body.id': { run: 'ref' } }, transform: null, ...over }) as unknown as Parameters<typeof stateLockWriteBackProblems>[0][number];
  const hiddenCols = new Map([['review', new Set(['price', 'total'])]]);

  it('warns when an emitter transform reads the row and the write-back puts its output in the run context or a column', () => {
    const [p, ...rest] = stateLockWriteBackProblems([em({ transform: wf(['row']) })], hiddenCols);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ level: 'warning', code: 'state_lock_transform_copy', path: 'emitters.e1.transform' });
    expect(p!.message).toContain('price, total');
    expect(p!.message).toContain("'e1'");
    const col = stateLockWriteBackProblems([em({ transform: wf(['row']), writeBack: { 'body.id': { column: 'ref_no' } } })], hiddenCols);
    expect(col.map((x) => x.code)).toEqual(['state_lock_transform_copy']);
  });

  it('warns on config.inputs when the injected render says the inputs send a hidden column, naming only those columns', () => {
    const [p, ...rest] = stateLockWriteBackProblems([em({})], hiddenCols, undefined, () => ['price']);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ level: 'warning', code: 'state_lock_writeback_copy', path: 'emitters.e1.config.inputs' });
    expect(p!.message).toContain('price');
    expect(p!.message).not.toContain('total');
    expect(stateLockWriteBackProblems([em({})], hiddenCols, undefined, () => [])).toEqual([]);
  });

  it('is silent for a non-connector emitter, even with a write-back and a sending render', () => {
    expect(stateLockWriteBackProblems([em({ target: 'webhook', transform: wf(['row']) })], hiddenCols, undefined, () => ['price'])).toEqual([]);
  });

  it('is silent with no write-back, a disabled emitter, no row read, or nothing hidden', () => {
    expect(stateLockWriteBackProblems([em({ transform: wf(['row']), writeBack: null })], hiddenCols)).toEqual([]);
    expect(stateLockWriteBackProblems([em({ transform: wf(['row']), writeBack: {} })], hiddenCols)).toEqual([]);
    expect(stateLockWriteBackProblems([em({ transform: wf(['row']), enabled: false })], hiddenCols)).toEqual([]);
    expect(stateLockWriteBackProblems([em({ transform: wf(['actor']) })], hiddenCols)).toEqual([]);
    expect(stateLockWriteBackProblems([em({ transform: wf(['row']) })], new Map(), undefined, () => ['price'])).toEqual([]);
  });

  it('counts the columns another workflow on the table hides (the row can be in any state of it)', () => {
    const [p] = stateLockWriteBackProblems([em({ transform: wf(['row']) })], new Map(), new Map([['x', new Set(['secret'])]]));
    expect(p!.message).toContain('secret');
  });
});

describe('[access] stateLockWriteBackProblems: columns hidden on a trigger table (ACCESS-LOCK-HIDDEN-EMITTER-UNBOUND-TRIGGER)', () => {
  const em = (over: Record<string, unknown>) =>
    ({ id: 'e1', target: 'connector', enabled: true, payloadMapping: {}, writeBack: { 'body.id': { run: 'ref' } }, transform: null, ...over }) as unknown as Parameters<typeof stateLockWriteBackProblems>[0][number];

  it('warns for an unbound workflow (no state locks) when the render sends a trigger-table column, naming it', () => {
    const [p, ...rest] = stateLockWriteBackProblems([em({})], new Map(), undefined, () => ['secret'], new Set(['secret', 'other']));
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ level: 'warning', code: 'state_lock_writeback_copy', path: 'emitters.e1.config.inputs' });
    expect(p!.message).toContain('secret');
  });

  it('warns about a row-reading transform of an UNBOUND workflow, naming the trigger-table column', () => {
    const wf = { functionId: 'f', versionId: null, bindings: [{ name: 'b0', kind: 'row' }] };
    const [p, ...rest] = stateLockWriteBackProblems([em({ transform: wf })], new Map(), undefined, undefined, new Set(['secret']));
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ level: 'warning', code: 'state_lock_transform_copy' });
    expect(p!.message).toContain('secret');
  });

  it('is silent when nothing hidden is sent, or there are no trigger-hidden columns and no state locks', () => {
    expect(stateLockWriteBackProblems([em({})], new Map(), undefined, () => [], new Set(['secret']))).toEqual([]);
    expect(stateLockWriteBackProblems([em({})], new Map(), undefined, () => ['secret'], new Set())).toEqual([]);
  });
});
