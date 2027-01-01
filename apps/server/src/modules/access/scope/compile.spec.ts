import type { AttributeDefinitionDTO, JsonLogic } from '@wb/types';
import { ActorParam, bindActor, compileScope, scopeLinkedTables, validateScope } from './compile';
import { actorFixture, FIXTURE_WORKSPACE_ID, tableMetaFixture } from './fixtures';

describe('[access] compileScope', () => {
  const meta = tableMetaFixture({
    region: 'single_select',
    amount: 'number',
    tags: 'multi_select',
    vendor: { link: 'vendors' },
    notes: 'long_text',
    doc: 'file',
    spot: 'location',
    title: 'text',
    due: 'date',
    approved: 'checkbox',
    stage: 'status',
    owner: 'member',
  });
  const vendors = tableMetaFixture({ owner: 'member', name: 'text', stage: 'status' }, { key: 'vendors' });
  const links = new Map([['vendor', vendors]]); // keyed by the link column key (02 §3)
  const phys = (key: string) => `"r"."${meta.columnsByKey.get(key)!.physicalName}"`;

  test('created by me → parameterized predicate with actor marker', () => {
    const p = compileScope({ '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] }, meta);
    expect(p.sql).toBe('"r"."created_by" = $1');
    expect(p.params[0]).toEqual(new ActorParam('id'));
    expect(bindActor(p, actorFixture({ userId: 'u9' })).params).toEqual(['u9']);
    expect(bindActor(p, actorFixture({ userId: 'u9' })).sql).toBe('"r"."created_by" = $1');
  });

  test('missing actor attribute binds to false', () => {
    const p = bindActor(compileScope({ '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] }, meta), actorFixture({ attributes: {} }));
    expect(p.sql).toBe('false');
    expect(p.params).toEqual([]);
  });

  test('missing actor value: "!=" binds to true; a non-user actor has no id', () => {
    const ne = compileScope({ '!=': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] }, meta);
    expect(bindActor(ne, actorFixture({ attributes: {} })).sql).toBe('true');
    expect(bindActor(ne, actorFixture({ attributes: { region: 'south' } }))).toEqual({ sql: `${phys('region')} is distinct from $1`, params: ['south'] });
    const mine = compileScope({ '==': [{ var: 'row.owner' }, { var: 'actor.id' }] }, meta);
    expect(bindActor(mine, actorFixture({ kind: 'system', userId: null })).sql).toBe('false');
  });

  test('bound predicates fold constants through and / or / !', () => {
    const s: JsonLogic = {
      or: [
        { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] },
        { '!': { '==': [{ var: 'row.owner' }, { var: 'actor.attributes.boss' }] } },
      ],
    };
    expect(bindActor(compileScope(s, meta), actorFixture()).sql).toBe('true');
    expect(bindActor(compileScope({ and: [{ '==': [{ var: 'row.amount' }, 5] }, s] }, meta), actorFixture()).sql).toBe(
      `${phys('amount')} = $1::numeric`,
    );
  });

  test('typed comparison and literal values are parameters, never inlined', () => {
    const p = compileScope({ '>': [{ var: 'row.amount' }, '1; drop table x'] }, meta);
    expect(p.sql).toMatch(/^"r"\."amount" > \$1::numeric$/);
    expect(p.params).toEqual(['1; drop table x']);
  });

  test('literal on the left flips the comparison; text ordering uses the C collation', () => {
    expect(compileScope({ '<': [100, { var: 'row.amount' }] }, meta).sql).toBe(`${phys('amount')} > $1::numeric`);
    expect(compileScope({ '<=': [{ var: 'row.title' }, 'm'] }, meta).sql).toBe(`${phys('title')} collate "C" <= $1::text`);
    expect(compileScope({ '>=': [{ var: 'row.due' }, '2026-01-01'] }, meta).sql).toBe(`${phys('due')} >= $1::date`);
    expect(compileScope({ '<': [{ var: 'row.created_at' }, '2026-01-01T00:00:00Z'] }, meta).sql).toBe('"r"."created_at" < $1::timestamptz');
  });

  test('between form a < x < b', () =>
    expect(compileScope({ '<': [1, { var: 'row.amount' }, 10] }, meta)).toEqual({
      sql: `(${phys('amount')} > $1::numeric and ${phys('amount')} < $2::numeric)`,
      params: [1, 10],
    }));

  test('null literals and "!="', () => {
    expect(compileScope({ '==': [{ var: 'row.region' }, null] }, meta).sql).toBe(`${phys('region')} is null`);
    expect(compileScope({ '!=': [null, { var: 'row.region' }] }, meta).sql).toBe(`${phys('region')} is not null`);
    expect(compileScope({ '!=': [{ var: 'row.region' }, 'south'] }, meta)).toEqual({ sql: `${phys('region')} is distinct from $1::text`, params: ['south'] });
    expect(compileScope({ '==': [{ var: 'row.approved' }, true] }, meta).sql).toBe(`${phys('approved')} = $1::boolean`);
    expect(compileScope({ '==': [{ var: 'row.tags' }, null] }, meta).sql).toBe(`${phys('tags')} is null`);
  });

  test('negation is two-valued: "!" compiles to "is not true"', () => {
    expect(compileScope({ '!': { '<': [{ var: 'row.amount' }, 100] } }, meta).sql).toBe(`(${phys('amount')} < $1::numeric) is not true`);
    expect(compileScope({ '!!': { '<': [{ var: 'row.amount' }, 100] } }, meta).sql).toBe(`(${phys('amount')} < $1::numeric) is true`);
  });

  test('unbound "!=" against an actor value is null-safe', () =>
    expect(compileScope({ '!=': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] }, meta).sql).toBe(`(${phys('region')} = $1) is not true`));

  test('and / or nest with local parameters', () => {
    const p = compileScope(
      { and: [{ or: [{ '==': [{ var: 'row.region' }, 'a'] }, { '>': [{ var: 'row.amount' }, 5] }] }, { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] }] },
      meta,
    );
    expect(p.sql).toBe(`((${phys('region')} = $1::text or ${phys('amount')} > $2::numeric) and "r"."created_by" = $3)`);
    expect(p.params).toEqual(['a', 5, new ActorParam('id')]);
  });

  test('true / false scopes and a bare checkbox var', () => {
    expect(compileScope(true, meta)).toEqual({ sql: 'true', params: [] });
    expect(compileScope(false, meta)).toEqual({ sql: 'false', params: [] });
    expect(compileScope({ var: 'row.approved' }, meta).sql).toBe(`${phys('approved')} is true`);
  });

  test('in forms', () => {
    expect(compileScope({ in: [{ var: 'row.region' }, ['north', 'south']] }, meta)).toEqual({
      sql: `${phys('region')} = any($1::text[])`,
      params: [['north', 'south']],
    });
    expect(compileScope({ in: ['urgent', { var: 'row.tags' }] }, meta)).toEqual({ sql: `$1::text = any(${phys('tags')})`, params: ['urgent'] });
    const actorIn = compileScope({ in: [{ var: 'row.region' }, { var: 'actor.attributes.regions' }] }, meta);
    expect(actorIn.sql).toBe(`${phys('region')} = any($1)`);
    expect(bindActor(actorIn, actorFixture({ attributes: { regions: ['a', 'b'] } })).params).toEqual([['a', 'b']]);
    expect(bindActor(actorIn, actorFixture({ attributes: { regions: 'a' } })).sql).toBe('false');
  });

  test('assignees compiles to an exists over row_assignees with the workspace id as a parameter', () => {
    const p = compileScope({ in: [{ var: 'actor.id' }, { var: 'row.assignees' }] }, meta);
    expect(p.sql).toBe('exists (select 1 from "public"."row_assignees" "a" where "a"."workspace_id" = $1::uuid and "a"."table_id" = $2::uuid and "a"."row_id" = "r"."id" and "a"."user_id" = $3)');
    expect(p.params).toEqual([FIXTURE_WORKSPACE_ID, meta.table.id, new ActorParam('id')]);
    expect(bindActor(p, actorFixture({ userId: 'u1' })).params).toEqual([FIXTURE_WORKSPACE_ID, meta.table.id, 'u1']);
  });

  test('actor role membership compiles to an actor-bound boolean', () => {
    const p = compileScope({ in: ['approver', { var: 'actor.roles' }] }, meta);
    expect(p.sql).toBe('$1::boolean');
    expect(p.params[0]).toBeInstanceOf(ActorParam);
    expect(bindActor(p, actorFixture({ roles: ['member', 'approver'] })).sql).toBe('true');
    expect(bindActor(p, actorFixture({ roles: ['member'] })).sql).toBe('false');
    const either = compileScope({ or: [{ in: ['approver', { var: 'actor.roles' }] }, { '==': [{ var: 'row.owner' }, { var: 'actor.id' }] }] }, meta);
    expect(bindActor(either, actorFixture({ userId: 'u1', roles: ['member'] }))).toEqual({ sql: `${phys('owner')} = $1`, params: ['u1'] });
  });

  test('status columns via row._status.<key>', () =>
    expect(compileScope({ '==': [{ var: 'row._status.stage' }, 'review'] }, meta).sql).toBe(`${phys('stage')} = $1::text`));

  // the linked table's guard, ANDed at the predicate's top level; its two params follow the leaf's own
  const guard = (n: number) => `private.assert_schema_version($${n}::uuid, $${n + 1}::bigint)`;

  test('one-level link traversal uses the linked table', () => {
    const p = compileScope({ '==': [{ var: 'row.vendor.owner' }, { var: 'actor.id' }] }, meta, links);
    expect(p.sql).toMatch(/exists \(select 1 from "data_x"\."vendors" "l"/);
    const lOwner = `"l"."${vendors.columnsByKey.get('owner')!.physicalName}"`;
    expect(p.sql).toBe(`(${guard(2)} and exists (select 1 from "${vendors.schema}"."${vendors.physicalName}" "l" where "l"."id" = ${phys('vendor')} and ${lOwner} = $1))`);
  });

  test('a link comparison that matches a missing linked value becomes "not exists … is not true"', () => {
    const lOwner = `"l"."${vendors.columnsByKey.get('owner')!.physicalName}"`;
    const from = `from "${vendors.schema}"."${vendors.physicalName}" "l" where "l"."id" = ${phys('vendor')}`;
    expect(compileScope({ '==': [{ var: 'row.vendor.owner' }, null] }, meta, links).sql).toBe(`(${guard(1)} and not exists (select 1 ${from} and (${lOwner} is null) is not true))`);
    expect(compileScope({ '!=': [{ var: 'row.vendor.owner' }, 'x'] }, meta, links).sql).toBe(`(${guard(2)} and not exists (select 1 ${from} and (${lOwner} is distinct from $1::uuid) is not true))`);
  });

  // #952: one link hop reads the linked row's status, as row._status.<key> reads the row's own
  test('row.<link>._status.<key> reads the linked table status column, with the linked table guard', () => {
    const p = compileScope({ '==': [{ var: 'row.vendor._status.stage' }, 'review'] }, meta, links);
    const lStage = `"l"."${vendors.columnsByKey.get('stage')!.physicalName}"`;
    expect(p.sql).toBe(`(${guard(2)} and exists (select 1 from "${vendors.schema}"."${vendors.physicalName}" "l" where "l"."id" = ${phys('vendor')} and ${lStage} = $1::text))`);
  });

  test('a linked status that is missing (no link, other state) does not match; a negation keeps the three-valued form', () => {
    const lStage = `"l"."${vendors.columnsByKey.get('stage')!.physicalName}"`;
    const from = `from "${vendors.schema}"."${vendors.physicalName}" "l" where "l"."id" = ${phys('vendor')}`;
    expect(compileScope({ '!=': [{ var: 'row.vendor._status.stage' }, 'closed'] }, meta, links).sql).toBe(`(${guard(2)} and not exists (select 1 ${from} and (${lStage} is distinct from $1::text) is not true))`);
    expect(compileScope({ '!': { '==': [{ var: 'row.vendor._status.stage' }, 'closed'] } }, meta, links).sql).toContain('is not true');
  });

  test('a linked status is listed among the linked tables of the predicate (its schema-version guard)', () =>
    expect(scopeLinkedTables(compileScope({ in: [{ var: 'row.vendor._status.stage' }, ['open', 'review']] }, meta, links)).map((m) => m.table.key)).toEqual(['vendors']));

  test.each([
    [{ '==': [{ var: 'row.vendor._status.owner' }, 'u1'] }, 'is not a status column'],
    [{ '==': [{ var: 'row.vendor._status.ghost' }, 'a'] }, 'unknown column'],
    [{ '==': [{ var: 'row.vendor._status' }, 'a'] }, 'use row.<link>._status.<status column key>'],
    [{ '==': [{ var: 'row.vendor._status.stage.x' }, 'a'] }, 'one level'],
    [{ '==': [{ var: 'row.region._status.stage' }, 'a'] }, 'not a link'],
    [{ in: [{ var: 'actor.id' }, { var: 'row.vendor.assignees' }] }, 'assignees'],
  ])('a linked status stays strict: rejects %j (%s)', (s, why) =>
    expect(() => compileScope(s as JsonLogic, meta, links)).toThrow(
      expect.objectContaining({ code: 'scope_not_compilable', message: expect.stringContaining(why) }),
    ));

  test('links can also be found by the linked table id', () =>
    expect(compileScope({ '==': [{ var: 'row.vendor.name' }, 'Acme'] }, meta, new Map([['whatever', vendors]])).sql).toContain('exists (select 1 from'));

  test.each([
    [{ '==': [{ var: 'row.ghost' }, 1] }, 'unknown column'],
    [{ '==': [{ var: 'row.vendor.owner.name' }, 1] }, 'one level'],
    [{ '+': [1, 2] }, 'operator +'],
    [{ some: [{ var: 'row.tags' }, { '==': [{ var: '' }, 'a'] }] }, 'operator some'],
    [{ if: [true, true, false] }, 'operator if'],
    [{ cat: ['a', 'b'] }, 'operator cat'],
    [{ '===': [{ var: 'row.region' }, 'a'] }, 'operator ==='],
    [{ '<': [{ var: 'row.doc' }, 1] }, 'file'],
    [{ '==': [{ var: 'row.doc' }, null] }, 'file'],
    [{ '==': [{ var: 'row.spot' }, null] }, 'location'],
    [{ '<': [{ var: 'row.notes' }, 'a'] }, 'long_text'],
    [{ '<': [{ var: 'row.approved' }, true] }, 'ordering'],
    [{ var: ['row.region', 'x'] }, 'default'],
    [{ '==': [{ var: ['row.region', 'x'] }, 'a'] }, 'default'],
    [{ '==': [{ var: 'row.region.x' }, 'u1'] }, 'not a link'],
    [{ '==': [{ var: 'actor.kind' }, 'user'] }, 'actor.kind'],
    [{ '==': [{ '+': [{ var: 'row.amount' }, 1] }, 2] }, 'operator +'],
    [{ '==': [{ var: 'row.tags' }, 'a'] }, 'multi_select'],
    [{ var: 'row.region' }, 'boolean'],
    [{ and: ['yes'] }, 'boolean'],
    [{ in: [{ var: 'row.region' }, 'south'] }, 'in'],
    [{ '==': [{ var: 'row.region' }] }, 'two'],
    [{ '==': [{ var: 'row.stage' }, 'review'] }, 'row._status.stage'],
  ])('rejects %j (%s)', (s, why) =>
    expect(() => compileScope(s as JsonLogic, meta, links)).toThrow(
      expect.objectContaining({ code: 'scope_not_compilable', message: expect.stringContaining(why) }),
    ));

  test('link traversal without the linked table in links is refused', () =>
    expect(() => compileScope({ '==': [{ var: 'row.vendor.owner' }, 'u1'] }, meta)).toThrow(
      expect.objectContaining({ code: 'scope_not_compilable', message: expect.stringContaining('links not loaded') }),
    ));

  test('deleted columns are unknown', () => {
    const m = tableMetaFixture({ gone: 'text' });
    m.columnsByKey.get('gone')!.deletedAt = '2026-01-01T00:00:00Z';
    expect(() => compileScope({ '==': [{ var: 'row.gone' }, 'a'] }, m)).toThrow(expect.objectContaining({ message: expect.stringContaining('unknown column') }));
  });

  test('bindActor also binds a predicate that lost its compile plan (null-safe substitution)', () => {
    const p = compileScope({ '!=': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] }, meta);
    const copy = { sql: p.sql, params: [...p.params] };
    expect(bindActor(copy, actorFixture())).toEqual({ sql: p.sql, params: [null] });
  });

  test('a copied predicate binds with the same typed coercion as the planned path', () => {
    // planned: an ill-typed actor value is "missing" → false; the copy must not let pg coerce 'true' into a boolean
    const p = compileScope({ '==': [{ var: 'row.approved' }, { var: 'actor.attributes.flag' }] }, meta);
    const a = actorFixture({ attributes: { flag: 'true' } });
    expect(bindActor(p, a).sql).toBe('false');
    expect(bindActor({ ...p }, a)).toEqual({ sql: p.sql, params: [null] });
    const tags = compileScope({ in: [{ var: 'row.region' }, { var: 'actor.attributes.regions' }] }, meta);
    expect(bindActor({ ...tags }, actorFixture({ attributes: { regions: 'a' } })).params).toEqual([null]);
    expect(bindActor({ ...tags }, actorFixture({ attributes: { regions: ['a', 5, {}] } })).params).toEqual([['a', '5', null]]);
    const role = compileScope({ in: ['approver', { var: 'actor.roles' }] }, meta);
    expect(bindActor({ ...role }, actorFixture({ roles: ['approver'] })).params).toEqual([true]);
  });

  test('bindActor refuses an untyped marker in a predicate without a plan', () =>
    expect(() => bindActor({ sql: '"r"."id" = $1', params: [new ActorParam('id')] }, actorFixture())).toThrow('no compiled type'));

  test('object prototype keys are not system columns', () =>
    expect(() => compileScope({ '==': [{ var: 'row.constructor' }, 'a'] }, meta)).toThrow(expect.objectContaining({ message: expect.stringContaining('unknown column') })));

  describe('validateScope', () => {
    const attrs: AttributeDefinitionDTO[] = [
      { key: 'region', label: 'Region', type: 'select', options: null, source: null, position: 0 },
      { key: 'limit', label: 'Limit', type: 'number', options: null, source: null, position: 1 },
      { key: 'reports_to', label: 'Reports to', type: 'member', options: null, source: null, position: 2 },
    ];

    test('a member attribute fits row.assignees', () =>
      expect(() => validateScope({ in: [{ var: 'actor.attributes.reports_to' }, { var: 'row.assignees' }] }, meta, links, attrs)).not.toThrow());

    test('a member attribute refuses row.id (a row id is not a user id)', () =>
      expect(() => validateScope({ '==': [{ var: 'row.id' }, { var: 'actor.attributes.reports_to' }] }, meta, links, attrs)).toThrow(
        expect.objectContaining({ code: 'scope_not_compilable' }),
      ));

    test('a member attribute compares with member columns, not with text or other tables', () => {
      expect(() => validateScope({ '==': [{ var: 'row.owner' }, { var: 'actor.attributes.reports_to' }] }, meta, links, attrs)).not.toThrow();
      expect(() => validateScope({ '==': [{ var: 'row.created_by' }, { var: 'actor.attributes.reports_to' }] }, meta, links, attrs)).not.toThrow();
      expect(() => validateScope({ '==': [{ var: 'row.title' }, { var: 'actor.attributes.reports_to' }] }, meta, links, attrs)).toThrow(
        expect.objectContaining({ code: 'scope_not_compilable' }),
      );
      expect(() => validateScope({ '==': [{ var: 'row.vendor' }, { var: 'actor.attributes.reports_to' }] }, meta, links, attrs)).toThrow(
        expect.objectContaining({ code: 'scope_not_compilable' }),
      );
    });

    test('refuses an undefined attribute', () =>
      expect(() => validateScope({ '==': [{ var: 'row.region' }, { var: 'actor.attributes.dept' }] }, meta, links, [])).toThrow(
        expect.objectContaining({ code: 'unknown_attribute' }),
      ));

    test('accepts defined attributes of a compatible type', () => {
      expect(() => validateScope({ '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] }, meta, links, attrs)).not.toThrow();
      expect(() => validateScope({ '<=': [{ var: 'row.amount' }, { var: 'actor.attributes.limit' }] }, meta, links, attrs)).not.toThrow();
    });

    test('refuses an attribute whose type cannot compare with the column', () =>
      expect(() => validateScope({ '==': [{ var: 'row.amount' }, { var: 'actor.attributes.region' }] }, meta, links, attrs)).toThrow(
        expect.objectContaining({ code: 'scope_not_compilable', message: expect.stringContaining('region') }),
      ));

    test('refuses literals that do not fit the column type', () => {
      expect(() => validateScope({ '>': [{ var: 'row.amount' }, '1; drop table x'] }, meta, links, attrs)).toThrow(
        expect.objectContaining({ code: 'scope_not_compilable', message: expect.stringContaining('number') }),
      );
      expect(() => validateScope({ '==': [{ var: 'row.owner' }, 'bob'] }, meta, links, attrs)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
      expect(() => validateScope({ '==': [{ var: 'row.due' }, '2026-13-45'] }, meta, links, attrs)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
      expect(() => validateScope({ '==': [{ var: 'row.approved' }, 'yes'] }, meta, links, attrs)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
      expect(() => validateScope({ in: [{ var: 'row.amount' }, [1, 'x']] }, meta, links, attrs)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
      expect(() => validateScope({ '==': [{ var: 'row.amount' }, '12.5'] }, meta, links, attrs)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
      expect(() => validateScope({ '<': [{ var: 'row.created_at' }, '2026-01-01'] }, meta, links, attrs)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
      expect(() => validateScope({ '<': [{ var: 'row.created_at' }, '2026-01-01T10:00'] }, meta, links, attrs)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
      expect(() =>
        validateScope(
          { and: [{ '==': [{ var: 'row.amount' }, 12.5] }, { '<': [{ var: 'row.created_at' }, '2026-01-01T10:00:00+05:30'] }, { in: [{ var: 'row.region' }, ['a', null]] }] },
          meta,
          links,
          attrs,
        ),
      ).not.toThrow();
    });
  });
  describe('table-sourced attributes (row ids)', () => {
    const hubsId = tableMetaFixture({}, { key: 'hubs' }).table.id;
    const citiesId = tableMetaFixture({}, { key: 'cities' }).table.id;
    const depots = tableMetaFixture({ city: { link: 'cities' }, name: 'text' }, { key: 'depots' });
    const cities = tableMetaFixture({ name: 'text' }, { key: 'cities' });
    const shipments = tableMetaFixture({ hub: { link: 'hubs' }, dp: { link: 'depots' }, label: 'text', tags: 'multi_select', owner: 'member', tier: { link: 'cities' } }, { key: 'shipments' });
    const lk = new Map([
      ['hub', tableMetaFixture({ name: 'text' }, { key: 'hubs' })],
      ['dp', depots],
      ['tier', cities],
    ]);
    const def = (key: string, type: AttributeDefinitionDTO['type'], table: string | null): AttributeDefinitionDTO => ({
      key,
      label: key,
      type,
      options: table ? null : type === 'select' || type === 'multi_select' ? [{ value: 'a', label: 'A' }] : null,
      source: table ? { table, labelColumn: 'name' } : null,
      position: 0,
    });
    const attrs = [def('hub', 'select', hubsId), def('hubs', 'multi_select', hubsId), def('city', 'select', citiesId), def('code', 'select', null), def('codes', 'multi_select', null)];
    const v = (scope: JsonLogic) => validateScope(scope, shipments, lk, attrs);
    const refused = (scope: JsonLogic) => expect(() => v(scope)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
    const A = (k: string) => ({ var: `actor.attributes.${k}` });

    test('accepts a sourced select against a link column of the same table', () => {
      expect(() => v({ '==': [{ var: 'row.hub' }, A('hub')] })).not.toThrow();
      expect(() => v({ '!=': [{ var: 'row.hub' }, A('hub')] })).not.toThrow();
      expect(() => v({ in: [{ var: 'row.hub' }, A('hubs')] })).not.toThrow();
    });
    test('accepts row.id of the scoped table, one link traversal, and row.<link>.id', () => {
      const own = [def('me', 'select', shipments.table.id)];
      expect(() => validateScope({ '==': [{ var: 'row.id' }, A('me')] }, shipments, lk, own)).not.toThrow();
      expect(() => v({ '==': [{ var: 'row.dp.city' }, A('city')] })).not.toThrow();
      expect(() => v({ '==': [{ var: 'row.hub.id' }, A('hub')] })).not.toThrow();
      expect(() => v({ '==': [{ var: 'row.tier.id' }, A('city')] })).not.toThrow();
    });
    test('binds the id as a uuid parameter', () => {
      const p = compileScope({ '==': [{ var: 'row.hub' }, A('hub')] }, shipments, lk);
      const id = '0190a000-0000-7000-8000-0000000000b1';
      expect(bindActor(p, actorFixture({ attributes: { hub: id } })).params).toEqual([id]);
      expect(bindActor(p, actorFixture({ attributes: { hub: 'HQ' } })).sql).toBe('false');
      const many = compileScope({ in: [{ var: 'row.hub' }, A('hubs')] }, shipments, lk);
      expect(bindActor(many, actorFixture({ attributes: { hubs: [id] } })).params).toEqual([[id]]);
    });
    test('refuses a source table that differs from the column', () => {
      refused({ '==': [{ var: 'row.hub' }, A('city')] });
      refused({ '==': [{ var: 'row.dp.city' }, A('hub')] });
      refused({ '==': [{ var: 'row.id' }, A('hub')] });
      refused({ '==': [{ var: 'row.dp.id' }, A('city')] });
    });
    test('refuses text, member and non-link columns for a sourced attribute', () => {
      refused({ '==': [{ var: 'row.label' }, A('hub')] });
      refused({ '==': [{ var: 'row.owner' }, A('hub')] });
      refused({ '==': [{ var: 'row.created_by' }, A('hub')] });
      refused({ '==': [{ var: 'row.dp.name' }, A('city')] });
      refused({ in: [A('hub'), { var: 'row.tags' }] });
    });
    test('refuses the wrong arity: sourced select vs array, sourced multi_select vs scalar', () => {
      refused({ in: [{ var: 'row.hub' }, A('hub')] });
      refused({ '==': [{ var: 'row.hub' }, A('hubs')] });
    });
    test('an unsourced text attribute never fits a uuid column', () => {
      refused({ '==': [{ var: 'row.hub' }, A('code')] });
      refused({ in: [{ var: 'row.hub' }, A('codes')] });
      expect(() => v({ '==': [{ var: 'row.label' }, A('code')] })).not.toThrow();
      expect(() => v({ in: [{ var: 'row.label' }, A('codes')] })).not.toThrow();
    });
  });
});

// [access] Task 7c: a link traversal names the linked table's stored name and guards its schema version.
describe('[access] compileScope stored names and schema-version guard', () => {
  const orders = tableMetaFixture({ vendor: { link: 'vendors' } });
  const vendors = { ...tableMetaFixture({ owner: 'member' }, { key: 'vendors' }), schema: 'data_x', physicalName: 'vendors', schemaVersion: 3 };
  const links = new Map([['vendor', vendors]]);

  test('the linked table is named by its stored name with one assert_schema_version for it', () => {
    const p = compileScope({ '==': [{ var: 'row.vendor.owner' }, { var: 'actor.id' }] }, orders, links);
    expect(p.sql).toContain('from "data_x"."vendors" "l"');
    expect(p.sql.match(/private\.assert_schema_version/g)).toHaveLength(1);
    expect(p.params).toEqual(expect.arrayContaining([vendors.table.id, 3]));
  });

  test('two leaves through the same link emit one guard for that table', () => {
    const both = { and: [{ '==': [{ var: 'row.vendor.owner' }, { var: 'actor.id' }] }, { '!=': [{ var: 'row.vendor.owner' }, { var: 'actor.id' }] }] };
    const p = compileScope(both, orders, links);
    expect(p.sql.match(/private\.assert_schema_version/g)).toHaveLength(1);
    expect(scopeLinkedTables(p).map((m) => m.table.id)).toEqual([vendors.table.id]);
    expect(scopeLinkedTables(bindActor(p, actorFixture())).map((m) => m.table.id)).toEqual([vendors.table.id]);
  });
});

describe('[rules] access conditions cannot call rules', () => {
  const meta = tableMetaFixture({ region: 'single_select', amount: 'number' });
  const refused = (logic: JsonLogic): unknown => {
    for (const fn of [() => compileScope(logic, meta), () => validateScope(logic, meta, undefined, [])]) {
      try {
        fn();
      } catch (e) {
        return e;
      }
    }
    return undefined;
  };

  test.each([
    ['a rule call', { '>': [{ rule: ['limit', { a: 1 }] }, 1] }],
    ['a nested rule call', { and: [{ '==': [{ var: 'row.region' }, 'x'] }, { or: [{ '<': [{ var: 'row.amount' }, { rule: ['limit', {}] }] }] }] }],
    ['a param', { '>': [{ var: 'row.amount' }, { param: 'free' }] }],
  ])('[rules] %s is 422 invalid_definition from compileScope and validateScope', (_n, logic) => {
    expect(refused(logic as JsonLogic)).toMatchObject({ code: 'invalid_definition', message: 'Access conditions cannot call rules' });
    expect(() => compileScope(logic as JsonLogic, meta)).toThrow('Access conditions cannot call rules');
    expect(() => validateScope(logic as JsonLogic, meta, undefined, [])).toThrow('Access conditions cannot call rules');
  });

  test('[rules] a condition with the old operators only compiles exactly as before', () => {
    const p = compileScope({ and: [{ '==': [{ var: 'row.region' }, 'eu'] }, { '>': [{ var: 'row.amount' }, 5] }] }, meta);
    expect(p.sql).toContain('"r"."');
    expect(p.params).toEqual(expect.arrayContaining(['eu', 5]));
    expect(() => validateScope({ '==': [{ var: 'row.region' }, 'eu'] }, meta, undefined, [])).not.toThrow();
  });
});

describe('[access] derived actor lists (actor.reports / actor.team)', () => {
  const meta = tableMetaFixture({ owner: 'member', title: 'text', region: 'single_select' });
  const attrs: AttributeDefinitionDTO[] = [
    { key: 'reports_to', label: 'Reports to', type: 'member', options: null, source: null, position: 0 },
    { key: 'region', label: 'Region', type: 'select', options: null, source: null, position: 1 },
  ];
  const mine = { in: [{ var: 'row.owner' }, { var: 'actor.team.reports_to' }] };
  const phys = `"r"."${meta.columnsByKey.get('owner')!.physicalName}"`;

  test('a member column in the actor team binds the resolved ids', () => {
    const p = bindActor(compileScope(mine, meta), actorFixture({ derived: { reports: {}, team: { reports_to: ['u2', 'u3'] }, truncated: [] } }));
    expect(p).toEqual({ sql: `${phys} = any($1)`, params: [['u2', 'u3']] });
  });

  test('created_by / updated_by and row.assignees (overlap) are legal needles', () => {
    const actor = actorFixture({ derived: { reports: { reports_to: ['u2'] }, team: {}, truncated: [] } });
    expect(bindActor(compileScope({ in: [{ var: 'row.created_by' }, { var: 'actor.reports.reports_to' }] }, meta), actor).sql).toBe('"r"."created_by" = any($1)');
    const a = bindActor(compileScope({ in: [{ var: 'row.assignees' }, { var: 'actor.reports.reports_to' }] }, meta), actor);
    expect(a.sql).toContain('"a"."user_id" = any($3)');
    expect(a.params.at(-1)).toEqual(['u2']);
  });

  test('an empty list matches nothing; a list the actor was not resolved for is derived_list_unresolved, not []', () => {
    expect(bindActor(compileScope(mine, meta), actorFixture({ derived: { reports: {}, team: { reports_to: [] }, truncated: [] } })).params).toEqual([[]]);
    expect(() => bindActor(compileScope(mine, meta), actorFixture())).toThrow(expect.objectContaining({ code: 'derived_list_unresolved' }));
  });

  test.each([
    ['a text column', { in: [{ var: 'row.title' }, { var: 'actor.team.reports_to' }] }],
    ['actor.id', { in: [{ var: 'actor.id' }, { var: 'actor.team.reports_to' }] }],
    ['a literal', { in: ['x', { var: 'actor.team.reports_to' }] }],
    ['a derived list as needle', { in: [{ var: 'actor.team.reports_to' }, { var: 'row.assignees' }] }],
  ])('[security] refuses %s', (_n, rule) => expect(() => compileScope(rule as JsonLogic, meta)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' })));

  test('[security] refuses a negated or compared derived list at compile', () => {
    expect(() => compileScope({ '!': [mine] }, meta)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
    expect(() => compileScope({ '==': [mine, false] }, meta)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
    expect(() => compileScope({ or: [mine, { '!': [mine] }] }, meta)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
  });

  test('validateScope requires a defined member attribute', () => {
    expect(() => validateScope(mine, meta, undefined, attrs)).not.toThrow();
    expect(() => validateScope({ in: [{ var: 'row.owner' }, { var: 'actor.team.nope' }] }, meta, undefined, attrs)).toThrow(expect.objectContaining({ code: 'unknown_attribute' }));
    expect(() => validateScope({ in: [{ var: 'row.owner' }, { var: 'actor.reports.region' }] }, meta, undefined, attrs)).toThrow(
      expect.objectContaining({ code: 'scope_not_compilable' }),
    );
  });
});
