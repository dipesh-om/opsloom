import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { FOR_EACH_MAX, type CommitEffect } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import { MAX_FIRE_DEPTH } from './effects-validate';
import { forEachItems, lockRuns, lockSet, planTargets, type EffectDeps, type TemplateFacts } from './effects-plan';

const WS = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const TABLE = '0199a0b2-7c1e-7d3a-9f00-0000000000bb';
const RUN = '0199a0b2-7c1e-7d3a-9f00-0000000000dd';
const rowId = (n: number): string => `0199a0b2-7c1e-7d3a-9f00-${String(n).padStart(12, '0')}`;
const META = { table: { id: TABLE }, schema: 's', physicalName: 't', schemaVersion: 1, columnsByKey: new Map() };

interface World {
  /** row id -> version of the live rows of the table */
  versions: Map<string, number>;
  /** row id -> ids of the running runs on it that define the fired transition */
  runs: Map<string, string[]>;
  /** the on_create workflows of the created row's table: published version ids by workflow id */
  bound?: { workflow_id: string; version_id: string }[];
  /** version id -> the transitions of that version */
  transitions?: Map<string, { key: string; name: string; commit_effects: unknown }[]>;
}

/** A Kysely transaction over a fake driver: answers the few statements planning issues from `world`; records every statement. */
function fakeTx(world: World): { tx: never; log: string[] } {
  const log: string[] = [];
  class Conn {
    async executeQuery(q: CompiledQuery) {
      const text = q.sql.trim().replace(/\s+/g, ' ');
      log.push(text);
      const last = String(q.parameters[q.parameters.length - 1]);
      if (text.includes('savepoint')) return { rows: [] };
      if (text.includes('public.table_workflows')) return { rows: world.bound ?? [] };
      if (text.includes('from "transitions"')) return { rows: (world.transitions?.get(q.parameters.find((p) => world.transitions?.has(String(p))) as string) ?? []).filter((t) => q.parameters.includes(t.key)) };
      if (text.includes('public.workflow_runs r')) return { rows: (world.runs.get(last) ?? []).map((id) => ({ id })) };
      if (text.startsWith('select id from')) return { rows: world.versions.has(last) ? [{ id: last }] : [] };
      if (text.startsWith('select version from')) return { rows: world.versions.has(last) ? [{ version: String(world.versions.get(last)) }] : [] };
      return { rows: [] };
    }
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncIterableIterator<never> {
      throw new Error('no streaming');
    }
  }
  class Driver extends DummyDriver {
    override async acquireConnection() {
      return new Conn() as never;
    }
  }
  const db = new Kysely<Record<string, never>>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
  });
  return { tx: db as never, log };
}

const deps = { catalog: { load: async () => META } } as unknown as EffectDeps;
const facts = (items: unknown): TemplateFacts =>
  ({
    ws: WS,
    run: { id: RUN, run_no: 1, workflow_id: 'wf', status: 'running', context: {}, depth: 0, correlation_key: null, started_by: null, started_by_roles: [], parent_run_id: null },
    workflowKey: 'wf',
    transition: { key: 'go', name: 'Go' },
    fromKey: 'a',
    toKey: 'b',
    table: null,
    rowId: null,
    row: null,
    input: {},
    calls: {},
    transforms: { split: { lines: items } },
    actor: { kind: 'user', userId: null, roles: [], attributes: {} },
    now: '2026-11-26T00:00:00Z',
  }) as unknown as TemplateFacts;

const fire = (extra: Partial<CommitEffect> = {}): CommitEffect =>
  ({ key: 'each', kind: 'for_each', table: '', over: 'transforms.split.lines', effect: { key: 'f', kind: 'fire_transition', table: TABLE, transitionKey: 'done', target: { id: '{{item.rowId}}' } }, ...extra }) as unknown as CommitEffect;
const items = (n: number, from = 1): { rowId: string }[] => Array.from({ length: n }, (_, i) => ({ rowId: rowId(from + i) }));
const worldOf = (ids: string[], runs: Record<string, string[]> = {}): World => ({ versions: new Map(ids.map((id) => [id, 1])), runs: new Map(Object.entries(runs)) });
const codeOf = async (p: Promise<unknown>): Promise<string> => ((await p.catch((e: unknown) => e)) as PlatformError).code;

describe('[engine] forEachItems', () => {
  const root = { transforms: { split: { lines: [{ a: 1 }, { a: 2 }] } } };
  test('reads the list at the dotted path', () => {
    expect(forEachItems(root, 'transforms.split.lines', 500)).toEqual([{ a: 1 }, { a: 2 }]);
  });
  test('a missing value or null is an empty list', () => {
    expect(forEachItems(root, 'transforms.split.nothing', 500)).toEqual([]);
    expect(forEachItems({ transforms: { split: { lines: null } } }, 'transforms.split.lines', 500)).toEqual([]);
  });
  test('a non-list or a non-object item is for_each_source', () => {
    expect(() => forEachItems({ transforms: { split: { lines: 'x' } } }, 'transforms.split.lines', 500)).toThrow(expect.objectContaining({ code: 'for_each_source' }));
    expect(() => forEachItems({ transforms: { split: { lines: [{ a: 1 }, 3] } } }, 'transforms.split.lines', 500)).toThrow(expect.objectContaining({ code: 'for_each_source' }));
    expect(() => forEachItems({ transforms: { split: { lines: [[1]] } } }, 'transforms.split.lines', 500)).toThrow(expect.objectContaining({ code: 'for_each_source' }));
  });
  test('more than max is for_each_too_many with the count and the cap', () => {
    try {
      forEachItems(root, 'transforms.split.lines', 1);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toMatchObject({ code: 'for_each_too_many', details: { count: 2, max: 1 } });
    }
  });
});

describe('[engine] planTargets: for_each', () => {
  test('3 items give 3 targets in the lock set', async () => {
    const ids = [3, 1, 2].map(rowId);
    const { tx } = fakeTx(worldOf(ids));
    const plan = await planTargets(tx, deps, facts([3, 1, 2].map((n) => ({ rowId: rowId(n) }))), [fire()]);
    expect(plan.rows.map((r) => r.rowId).sort()).toEqual([1, 2, 3].map(rowId));
    expect(lockSet(null, plan)).toHaveLength(3);
    expect(plan.rows.every((r) => r.tableId === TABLE)).toBe(true);
  });
  test('a row named by two items is planned once; the fired runs are collected', async () => {
    const { tx } = fakeTx(worldOf([rowId(1)], { [rowId(1)]: ['run-b', 'run-a'] }));
    const plan = await planTargets(tx, deps, facts([{ rowId: rowId(1) }, { rowId: rowId(1) }]), [fire()]);
    expect(plan.rows).toHaveLength(1);
    expect(plan.runIds).toEqual(['run-a', 'run-b']);
  });
  test('an empty or missing list plans no targets', async () => {
    const { tx } = fakeTx(worldOf([]));
    expect((await planTargets(tx, deps, facts([]), [fire()])).rows).toEqual([]);
    expect((await planTargets(tx, deps, facts(null), [fire()])).rows).toEqual([]);
  });
  test('more items than the cap is for_each_too_many before any statement', async () => {
    const { tx, log } = fakeTx(worldOf([]));
    expect(await codeOf(planTargets(tx, deps, facts(items(FOR_EACH_MAX + 1)), [fire()]))).toBe('for_each_too_many');
    expect(log).toEqual([]);
    expect(await codeOf(planTargets(tx, deps, facts(items(3)), [fire({ max: 2 })]))).toBe('for_each_too_many');
  });
  test('a list that is not a list of objects is for_each_source', async () => {
    const { tx } = fakeTx(worldOf([]));
    expect(await codeOf(planTargets(tx, deps, facts('nope'), [fire()]))).toBe('for_each_source');
  });
  test('a for_each with a condition defers a bad list to the run (the condition is not evaluated in the plan)', async () => {
    const { tx } = fakeTx(worldOf([]));
    const plan = await planTargets(tx, deps, facts('nope'), [fire({ condition: { '==': [1, 2] } })]);
    expect(plan.rows).toEqual([]);
  });
  test('an inner create_row adds no targets', async () => {
    const { tx, log } = fakeTx(worldOf(items(3).map((i) => i.rowId)));
    const e = fire({ effect: { key: 'c', kind: 'create_row', table: TABLE, values: { name: '{{item.rowId}}' } } as unknown as CommitEffect });
    const plan = await planTargets(tx, deps, facts(items(3)), [e]);
    expect(plan.rows).toEqual([]);
    expect(log).toEqual([]);
    expect(await codeOf(planTargets(tx, deps, facts(items(FOR_EACH_MAX + 1)), [e]))).toBe('for_each_too_many');
  });
  test('the item name comes from as, and itemIndex is in the root', async () => {
    const ids = items(2).map((i) => i.rowId);
    const { tx } = fakeTx(worldOf(ids));
    const inner = { key: 'f', kind: 'fire_transition', table: TABLE, transitionKey: 'done', target: { id: '{{line.rowId}}' } } as unknown as CommitEffect;
    expect((await planTargets(tx, deps, facts(items(2)), [fire({ as: 'line', effect: inner })])).rows).toHaveLength(2);
  });
  test('FOR_EACH_MAX items are allowed: a for_each is one plan step, items have their own ceiling', async () => {
    const list = items(FOR_EACH_MAX);
    const { tx } = fakeTx(worldOf(list.map((i) => i.rowId)));
    const plan = await planTargets(tx, deps, facts(list), [fire()]);
    expect(plan.rows).toHaveLength(FOR_EACH_MAX);
  });
  test('two sibling for_each of 0.6 x FOR_EACH_MAX items exceed the total: for_each_too_many, never a silent stop', async () => {
    const part = Math.ceil(FOR_EACH_MAX * 0.6);
    const a = items(part);
    const b = items(part, part + 1);
    const { tx } = fakeTx(worldOf([...a, ...b].map((i) => i.rowId)));
    const f = facts(a);
    (f.transforms as Record<string, unknown>).other = { lines: b };
    const second = fire({ key: 'each2', over: 'transforms.other.lines' });
    const err = (await planTargets(tx, deps, f, [fire(), second]).catch((e: unknown) => e)) as PlatformError;
    expect(err.code).toBe('for_each_too_many');
    expect(err.details).toMatchObject({ count: FOR_EACH_MAX + 1, max: FOR_EACH_MAX });
  });
  test('the signature changes when an item target row changes version, and not otherwise', async () => {
    const list = items(2);
    const ids = list.map((i) => i.rowId);
    const a = await planTargets(fakeTx(worldOf(ids)).tx, deps, facts(list), [fire()]);
    const same = await planTargets(fakeTx(worldOf(ids)).tx, deps, facts(list), [fire()]);
    const bumped = worldOf(ids);
    bumped.versions.set(ids[1]!, 2);
    const b = await planTargets(fakeTx(bumped).tx, deps, facts(list), [fire()]);
    expect(same.signature).toBe(a.signature);
    expect(b.signature).not.toBe(a.signature);
  });

  test('[core] the runs are locked FOR NO KEY UPDATE, never FOR UPDATE: a function check audits into function_results on its own connection, whose FK takes FOR KEY SHARE on the run row', async () => {
    const f = fakeTx({ runs: new Map(), versions: new Map() } as never);
    await lockRuns(f.tx, 'ws', 'b-run', { runIds: ['a-run', 'b-run'] } as never);
    const q = f.log.find((l) => l.includes('workflow_runs'));
    expect(q).toMatch(/for no key update$/);
    expect(q).not.toMatch(/for update/);
    expect(q).toContain('order by "id"');
  });
});

describe('[engine] planTargets: a step fired on a row the commit creates', () => {
  const CAR = rowId(77);
  const SLOT_WF = '0199a0b2-7c1e-7d3a-9f00-0000000000a1';
  const SLOT_VER = '0199a0b2-7c1e-7d3a-9f00-0000000000a2';
  const SLOTS = '0199a0b2-7c1e-7d3a-9f00-0000000000cc';
  const create = { key: 'succ', kind: 'create_row', table: SLOTS, values: { car: '{{row.car.id}}', day: '{{input.day}}' } } as unknown as CommitEffect;
  const fireOn = { key: 'go', kind: 'fire_transition', table: SLOTS, target: { effect: 'succ' }, transitionKey: 'reserve' } as unknown as CommitEffect;
  const mark = { key: 'mark', kind: 'update_row', table: TABLE, target: { linkColumn: 'car' }, values: { tag: 'x' } };
  const reserve = (effects: unknown[] = [mark]) => ({ key: 'reserve', name: 'Reserve', commit_effects: effects });
  const world = (over: Partial<World> = {}): World => ({
    ...worldOf([CAR]),
    bound: [{ workflow_id: SLOT_WF, version_id: SLOT_VER }],
    transitions: new Map([[SLOT_VER, [reserve()]]]),
    ...over,
  });
  const f = (): TemplateFacts => ({ ...facts([]), row: { car: { id: CAR } }, input: { day: 'D1' } }) as unknown as TemplateFacts;

  test('the target the fired step reaches through the new row is in the plan (the car of the slot)', async () => {
    const plan = await planTargets(fakeTx(world()).tx, deps, f(), [create, fireOn]);
    expect(plan.rows).toEqual([{ tableId: TABLE, rowId: CAR }]);
    expect(lockSet(null, plan)).toHaveLength(1);
  });
  test('the signature names the car: a plan under the locks that reaches another car is RowChanged', async () => {
    const a = await planTargets(fakeTx(world()).tx, deps, f(), [create, fireOn]);
    const car2 = rowId(78);
    const w = worldOf([CAR, car2]);
    const b = await planTargets(fakeTx({ ...world(), versions: w.versions }).tx, deps, { ...f(), row: { car: { id: car2 } } } as unknown as TemplateFacts, [create, fireOn]);
    expect(b.signature).not.toBe(a.signature);
  });
  test('a create value that cannot be rendered is left out; what needs it stays lazy, what does not is still planned', async () => {
    const lazy = { ...create, values: { car: '{{row.nothing.id}}' } } as unknown as CommitEffect;
    expect((await planTargets(fakeTx(world()).tx, deps, f(), [lazy, fireOn])).rows).toEqual([]);
    const broken = { ...create, values: { car: '{{row.car.id}}', day: { expr: { '/': [1, 0] } } } } as unknown as CommitEffect;
    expect((await planTargets(fakeTx(world()).tx, deps, f(), [broken, fireOn])).rows).toHaveLength(1);
  });
  test('no on_create workflow, or none that has the step, plans nothing', async () => {
    expect((await planTargets(fakeTx(world({ bound: [] })).tx, deps, f(), [create, fireOn])).rows).toEqual([]);
    expect((await planTargets(fakeTx(world({ transitions: new Map([[SLOT_VER, [{ ...reserve(), key: 'other' }]]]) })).tx, deps, f(), [create, fireOn])).rows).toEqual([]);
  });
  test('two on_create workflows with the step is ambiguous: nothing is planned (the target is locked when written, as before)', async () => {
    const w2 = { workflow_id: '0199a0b2-7c1e-7d3a-9f00-0000000000a3', version_id: '0199a0b2-7c1e-7d3a-9f00-0000000000a4' };
    const w = world({ bound: [{ workflow_id: SLOT_WF, version_id: SLOT_VER }, w2], transitions: new Map([[SLOT_VER, [reserve()]], [w2.version_id, [reserve()]]]) });
    expect((await planTargets(fakeTx(w).tx, deps, f(), [create, fireOn])).rows).toEqual([]);
  });
  test('a target that names no earlier create_row of the same table plans nothing, and the create must come BEFORE the fire', async () => {
    const other = { ...fireOn, target: { effect: 'nope' } } as unknown as CommitEffect;
    expect((await planTargets(fakeTx(world()).tx, deps, f(), [create, other])).rows).toEqual([]);
    expect((await planTargets(fakeTx(world()).tx, deps, f(), [fireOn, create])).rows).toEqual([]);
    const otherTable = { ...fireOn, table: TABLE } as unknown as CommitEffect;
    expect((await planTargets(fakeTx(world()).tx, deps, f(), [create, otherTable])).rows).toEqual([]);
  });
  test('an unpublished or archived workflow is not bound: the query only reads published, unarchived on_create ones', async () => {
    const { tx, log } = fakeTx(world());
    await planTargets(tx, deps, f(), [create, fireOn]);
    const q = log.find((l) => l.includes('table_workflows'))!;
    expect(q).toContain("start_policy = 'on_create'");
    expect(q).toContain('archived_at is null');
    expect(q).toContain('published_version_id is not null');
  });
  // a step that creates a row of its own and fires a step on it: each level is one read of the on_create workflows of the slots table
  const chain = (steps: [string, string | null][]) =>
    new Map([[SLOT_VER, steps.map(([key, next]) => ({ key, name: key, commit_effects: next ? [{ key: 'c', kind: 'create_row', table: SLOTS, values: { car: '{{row.car.id}}' } }, { key: 'f', kind: 'fire_transition', table: SLOTS, target: { effect: 'c' }, transitionKey: next }, mark] : [mark] }))]]);
  const bindReads = (log: string[]): number => log.filter((l) => l.includes('table_workflows')).length;
  const top = { ...fireOn, transitionKey: 'r0' } as unknown as CommitEffect;

  test('a step that fires itself on a row it creates is cut by the path: planned once more, not to the depth', async () => {
    const w = world({ transitions: chain([['r0', 'r0']]) });
    const { tx, log } = fakeTx(w);
    const plan = await planTargets(tx, deps, f(), [create, top]);
    expect(plan.rows).toEqual([{ tableId: TABLE, rowId: CAR }]);
    expect(bindReads(log)).toBe(2); // the top fire, and the one inside r0; the path then holds r0
  });
  test('a chain of steps is not planned past the fire depth (MAX_FIRE_DEPTH levels)', async () => {
    const w = world({ transitions: chain([['r0', 'r1'], ['r1', 'r2'], ['r2', 'r3'], ['r3', 'r4'], ['r4', null]]) });
    const { tx, log } = fakeTx(w);
    const plan = await planTargets(tx, deps, f(), [create, top]);
    expect(bindReads(log)).toBe(MAX_FIRE_DEPTH); // r0, r1, r2 are read; the fire inside r2 would be depth 4 and is not
    expect(plan.rows).toEqual([{ tableId: TABLE, rowId: CAR }]); // the mark of r0 .. r2 (the same car); r4's is never reached
  });
});
