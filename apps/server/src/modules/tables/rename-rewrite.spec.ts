import { rewriteRowText } from '@wb/config-format';
import { rewriteFormDefinition, rewriteColumnMembers, rewriteEffects, rewriteFilterItems, rewriteEmitterTarget, namesColumn, rewriteInputs, rewriteInvoker, rewriteLinkedRefs, rewriteMappingTargets, rewritePayloadRowRefs, rewriteOwnSettings, rewriteReader, rewriteRelatedViewFilters, rewriteRowRefs, rewriteSorts, rewriteTransforms } from './rename-rewrite';

describe('[platform] column rename rewriters', () => {
  test('mapped inputs follow; a link input names another table and stays', () => {
    const inputs = { a: { column: 'qty' }, b: { link: 'owner', column: 'qty' }, c: { const: 1 } };
    expect(rewriteInputs(inputs, 'qty', 'units')).toEqual({ a: { column: 'units' }, b: { link: 'owner', column: 'qty' }, c: { const: 1 } });
  });

  test('a reader that found the column by same-name auto-mapping gets an explicit mapping', () => {
    const calc = { rule: 'double', pin: null, inputs: {}, asOf: null };
    expect(rewriteReader(calc, 'qty', 'units', new Set(['qty']))).toEqual({ ...calc, inputs: { qty: { column: 'units' } } });
    // an explicit mapping is rewritten, not duplicated
    const mapped = { ...calc, inputs: { qty: { column: 'qty' } } };
    expect(rewriteReader(mapped, 'qty', 'units', new Set(['qty']))).toEqual({ ...calc, inputs: { qty: { column: 'units' } } });
  });

  test('[platform] a previous input follows the rename, a check keeps its input name and gets no stray input', () => {
    expect(rewriteInputs({ was: { previous: 'qty' }, now: { column: 'qty' }, o: { previous: 'other' } }, 'qty', 'units')).toEqual({ was: { previous: 'units' }, now: { column: 'units' }, o: { previous: 'other' } });
    const check = { rule: 'same', inputs: { was: { previous: 'qty' } }, columns: [] };
    expect(rewriteReader(check, 'qty', 'units', new Set())).toEqual({ rule: 'same', inputs: { was: { previous: 'units' } }, columns: [] });
    // a declared input that carries the column's own name but is fed by previous is mapped already: no extra mapping is added
    const same = { rule: 'same', inputs: { qty: { previous: 'qty' } }, columns: [] };
    expect(rewriteReader(same, 'qty', 'units', new Set(['qty']))).toEqual({ rule: 'same', inputs: { qty: { previous: 'units' } }, columns: [] });
  });

  test('[platform] namesColumn: a previous source names the column, a link source another table\'s', () => {
    expect(namesColumn({ was: { previous: 'qty' } }, 'qty')).toBe(true);
    expect(namesColumn({ was: { previous: 'qty' } }, 'other')).toBe(false);
    expect(namesColumn({ b: { link: 'owner', column: 'qty' } }, 'qty')).toBe(false);
  });

  test('asOf and a check\'s named columns follow', () => {
    expect(rewriteReader({ inputs: {}, asOf: { column: 'due' }, columns: ['due', 'x'] }, 'due', 'due_on', new Set())).toEqual({ inputs: {}, asOf: { column: 'due_on' }, columns: ['due_on', 'x'] });
  });

  test('filters (clauses and OR groups), sorts, qualified refs', () => {
    const items = [{ column: 'qty', op: 'gt', value: 1 }, { any: [{ column: 'qty', op: 'eq', value: 2 }, { column: 'j.qty', op: 'eq', value: 3 }] }];
    expect(rewriteFilterItems(items, 'qty', 'units')).toEqual([{ column: 'units', op: 'gt', value: 1 }, { any: [{ column: 'units', op: 'eq', value: 2 }, { column: 'j.qty', op: 'eq', value: 3 }] }]);
    expect(rewriteSorts({ column: 'qty', dir: 'asc' }, 'qty', 'units')).toEqual({ column: 'units', dir: 'asc' });
    expect(rewriteSorts([{ column: 'a', dir: 'asc' }, { column: 'qty', dir: 'desc' }], 'qty', 'units')).toEqual([{ column: 'a', dir: 'asc' }, { column: 'units', dir: 'desc' }]);
  });

  test('form members named column at any depth; the field key is not a column', () => {
    const def = { sections: [{ fields: [{ key: 'qty', column: 'qty' }, { key: 'g', fields: [{ key: 'h', column: 'qty' }, { key: 'i', column: 'other' }] }] }] };
    expect(rewriteColumnMembers(def, 'qty', 'units')).toEqual({ sections: [{ fields: [{ key: 'qty', column: 'units' }, { key: 'g', fields: [{ key: 'h', column: 'units' }, { key: 'i', column: 'other' }] }] }] });
  });

  test('row references are matched on a path boundary only', () => {
    expect(rewriteRowRefs({ var: 'row.qty' }, 'qty', 'units')).toEqual({ var: 'row.units' });
    expect(rewriteRowRefs({ var: 'row.qty.sub' }, 'qty', 'units')).toEqual({ var: 'row.units.sub' });
    expect(rewriteRowRefs('Hello {{ row.qty }} and {{row.qty_total}}', 'qty', 'units')).toBe('Hello {{ row.units }} and {{row.qty_total}}');
    expect(rewriteRowRefs({ var: 'input.qty' }, 'qty', 'units')).toEqual({ var: 'input.qty' });
    expect(rewriteRowRefs('xrow.qty', 'qty', 'units')).toBe('xrow.qty');
  });

  test('mapping targets and transform steps; a run target stays', () => {
    expect(rewriteMappingTargets({ a: { column: 'qty' }, b: { run: 'ctx.x' } }, 'qty', 'units')).toEqual({ a: { column: 'units' }, b: { run: 'ctx.x' } });
    expect(rewriteTransforms([{ rule: 'r', inputs: { v: { column: 'qty' } }, asOf: { column: 'qty' }, map: { o: { column: 'qty' } } }], 'qty', 'units')).toEqual([{ rule: 'r', inputs: { v: { column: 'units' } }, asOf: { column: 'units' }, map: { o: { column: 'units' } } }]);
  });

  test('commit effects: values keys and lookup of the renamed table; link column and row refs only when bound to it', () => {
    const effects = [{ key: 'e', kind: 'update_row', table: 'T', target: { linkColumn: 'qty', lookup: { column: 'qty', value: 1 } }, values: { qty: '{{row.qty}}', other: 1 } }];
    expect(rewriteEffects(effects, { tableId: 'T', bound: true }, 'qty', 'units')).toEqual([{ key: 'e', kind: 'update_row', table: 'T', target: { linkColumn: 'units', lookup: { column: 'units', value: 1 } }, values: { units: '{{row.units}}', other: 1 } }]);
    expect(rewriteEffects(effects, { tableId: 'U', bound: false }, 'qty', 'units')).toEqual(effects);
  });

  test('[engine] a for_each inner effect and a fired input follow the rename like a top-level effect', () => {
    const effects = [
      { key: 'fire', kind: 'fire_transition', table: 'U', target: { linkColumn: 'title' }, transitionKey: 'go', input: { note: '{{row.title}}', n: { expr: { var: 'row.title' } } } },
      {
        key: 'each',
        kind: 'for_each',
        table: '',
        over: 'transforms.plan.items',
        effect: { key: 'add', kind: 'create_row', table: 'T', condition: { '!!': [{ var: 'row.title' }] }, values: { title: '{{item.name}}', ref: '{{row.title}}' } },
      },
      { key: 'each2', kind: 'for_each', table: '', over: 'transforms.plan.items', effect: { key: 'go', kind: 'fire_transition', table: 'U', target: { id: '{{item.id}}' }, transitionKey: 'go', input: { note: '{{row.title}}' } } },
    ];
    expect(rewriteEffects(effects, { tableId: 'T', bound: true }, 'title', 'line_title')).toEqual([
      { key: 'fire', kind: 'fire_transition', table: 'U', target: { linkColumn: 'line_title' }, transitionKey: 'go', input: { note: '{{row.line_title}}', n: { expr: { var: 'row.line_title' } } } },
      {
        key: 'each',
        kind: 'for_each',
        table: '',
        over: 'transforms.plan.items',
        effect: { key: 'add', kind: 'create_row', table: 'T', condition: { '!!': [{ var: 'row.line_title' }] }, values: { line_title: '{{item.name}}', ref: '{{row.line_title}}' } },
      },
      { key: 'each2', kind: 'for_each', table: '', over: 'transforms.plan.items', effect: { key: 'go', kind: 'fire_transition', table: 'U', target: { id: '{{item.id}}' }, transitionKey: 'go', input: { note: '{{row.line_title}}' } } },
    ]);
    // a workflow bound elsewhere: only the inner values keys on the renamed table follow; row refs belong to another table
    const notBound = rewriteEffects(effects, { tableId: 'T', bound: false }, 'title', 'line_title') as typeof effects;
    expect(notBound[1]!.effect).toEqual({ ...effects[1]!.effect, values: { line_title: '{{item.name}}', ref: '{{row.title}}' } });
    expect(notBound[0]).toEqual(effects[0]);
    expect(notBound[2]).toEqual(effects[2]);
  });

  test('own settings: record layout, count pills and the birthday rule follow; other settings stay', () => {
    const settings = {
      recordLayout: { sections: [{ title: 'A', fields: ['qty', 'note'] }] },
      countPills: { column: 'qty', other: 1 },
      birthdayRule: { dobColumn: 'qty', nameColumn: 'note', eligible: [{ column: 'qty', op: 'gt', value: 1 }] },
      keep: { column: 'qty' },
    };
    expect(rewriteOwnSettings(settings, 'qty', 'units')).toEqual({
      recordLayout: { sections: [{ title: 'A', fields: ['units', 'note'] }] },
      countPills: { column: 'units', other: 1 },
      birthdayRule: { dobColumn: 'units', nameColumn: 'note', eligible: [{ column: 'units', op: 'gt', value: 1 }] },
      keep: { column: 'qty' },
    });
    expect(rewriteOwnSettings({}, 'qty', 'units')).toEqual({});
  });

  test('related view filters follow only when the source link column is ours', () => {
    const settings = { relatedViews: [{ key: 'a', source: { kind: 'link', linkColumnId: 'mine' }, filters: [{ column: 'qty' }] }, { key: 'b', source: { kind: 'link', linkColumnId: 'theirs' }, filters: [{ column: 'qty' }] }] };
    const out = rewriteRelatedViewFilters(settings, 'qty', 'units', (id) => id === 'mine') as typeof settings;
    expect(out.relatedViews[0]!.filters).toEqual([{ column: 'units' }]);
    expect(out.relatedViews[1]!.filters).toEqual([{ column: 'qty' }]);
  });

  test('a reference after `$.` follows; one inside a longer path or name does not', () => {
    expect(rewriteRowRefs({ a: '$.row.qty', b: '{{row.qty}}', c: 'x.row.qty', d: 'row.qty_x', e: 'prow.qty' }, 'qty', 'units')).toEqual({ a: '$.row.units', b: '{{row.units}}', c: 'x.row.qty', d: 'row.qty_x', e: 'prow.qty' });
    expect(rewritePayloadRowRefs({ a: '$.payload.row.qty', b: 'payload.row.qty', c: 'row.qty' }, 'qty', 'units')).toEqual({ a: '$.payload.row.units', b: 'payload.row.units', c: 'row.qty' });
  });

  test('link traversal: row.<link>.<key> follows only through the named links', () => {
    const scope = { and: [{ '==': [{ var: 'row.owner.qty' }, 1] }, { '==': [{ var: 'row.other.qty' }, 1] }, { '==': [{ var: 'row.qty' }, 1] }] };
    expect(rewriteLinkedRefs(scope, ['owner'], 'qty', 'units')).toEqual({ and: [{ '==': [{ var: 'row.owner.units' }, 1] }, { '==': [{ var: 'row.other.qty' }, 1] }, { '==': [{ var: 'row.qty' }, 1] }] });
  });

  test('an invoker: row_updated columns and condition, fan-out filters and mapped payload.row paths of the renamed table', () => {
    const inv = {
      table_id: 'T',
      config: { columns: ['qty', 'note'], condition: { '==': [{ var: 'payload.row.qty' }, 1] }, fanOut: { tableId: 'U', filters: [{ column: 'qty', op: 'eq', value: 1 }], columns: ['qty'] } },
      input_mapping: { amount: '$.payload.row.qty' },
    };
    const out = rewriteInvoker(inv, 'T', 'qty', 'units');
    expect(out.config).toEqual({ columns: ['units', 'note'], condition: { '==': [{ var: 'payload.row.units' }, 1] }, fanOut: { tableId: 'U', filters: [{ column: 'qty', op: 'eq', value: 1 }], columns: ['qty'] } });
    expect(out.input_mapping).toEqual({ amount: '$.payload.row.units' });
    const fan = rewriteInvoker({ table_id: null, config: { fanOut: { tableId: 'T', filters: [{ column: 'qty', op: 'eq' }], columns: ['qty'] } }, input_mapping: { a: '$.payload.row.qty' } }, 'T', 'qty', 'units');
    expect(fan.config).toEqual({ fanOut: { tableId: 'T', filters: [{ column: 'units', op: 'eq' }], columns: ['units'] } });
    expect(fan.input_mapping).toEqual({ a: '$.payload.row.units' });
    // an invoker of another table is left alone
    const other = { table_id: 'U', config: { columns: ['qty'] }, input_mapping: { a: '$.payload.row.qty' } };
    expect(rewriteInvoker(other, 'T', 'qty', 'units')).toEqual({ config: other.config, input_mapping: other.input_mapping });
  });

  test('an emitter that writes to the renamed table renames its mapping keys; one that writes elsewhere is left', () => {
    const cfg = { table: 'cars', rowRef: '$.row.id', mapping: { qty: '$.row.qty', other: 1 } };
    expect(rewriteEmitterTarget(cfg, 'cars', 'qty', 'units')).toEqual({ table: 'cars', rowRef: '$.row.id', mapping: { units: '$.row.qty', other: 1 } });
    expect(rewriteEmitterTarget(cfg, 'vans', 'qty', 'units')).toEqual(cfg);
  });

  test('a form definition: column members, and row.<key> only inside the members that read the row; labels stay', () => {
    const def = {
      settings: { submit_label: 'row.qty is a label' },
      sections: [{ id: 's', title: 'Shows row.qty', visible_if: { var: 'row.qty' }, fields: [
        { key: 'a', type: 'text', column: 'qty', label: 'row.qty', prefill: 'row.qty', visible_if: { '>': [{ var: 'row.qty' }, 0] }, required_if: { var: 'row.qty' }, read_only_if: { var: 'row.qty' } },
        { key: 'b', type: 'text', column: 'other', prefill: 'row.other' },
      ] }],
      actions: [{ id: 'x', when: { var: 'row.qty' }, inputs: { p: '{{row.qty}}', q: { var: 'row.qty' }, r: 'row.other' }, map: { qty: 'result' } }],
    };
    const out = rewriteFormDefinition(def, 'qty', 'units') as typeof def;
    const a = out.sections[0]!.fields[0]!;
    expect([a.column, a.prefill, a.visible_if, a.required_if, a.read_only_if, a.label]).toEqual(['units', 'row.units', { '>': [{ var: 'row.units' }, 0] }, { var: 'row.units' }, { var: 'row.units' }, 'row.qty']);
    expect(out.sections[0]!.visible_if).toEqual({ var: 'row.units' });
    expect(out.sections[0]!.title).toBe('Shows row.qty');
    expect(out.sections[0]!.fields[1]).toEqual(def.sections[0]!.fields[1]);
    expect(out.actions[0]).toEqual({ ...def.actions[0], when: { var: 'row.units' }, inputs: { p: '{{row.units}}', q: { var: 'row.units' }, r: 'row.other' } });
    expect(out.settings).toEqual(def.settings);
    expect(def.sections[0]!.fields[0]!.prefill).toBe('row.qty');
  });

  test('a computed field\'s rules.expression and rules.text follow; other rules members and labels stay', () => {
    const def = { sections: [{ id: 's', fields: [
      { key: 'total', type: 'computed', label: 'row.qty', rules: { expression: { '*': [{ var: 'row.qty' }, 2] }, options: ['row.qty'] } },
      { key: 'note', type: 'display', rules: { text: 'Count {{row.qty}} of row.other' } },
    ] }] };
    const out = rewriteFormDefinition(def, 'qty', 'units') as typeof def;
    const [a, b] = out.sections[0]!.fields as unknown as { label: string; rules: Record<string, unknown> }[];
    expect([a!.rules.expression, a!.rules.options, a!.label, b!.rules.text]).toEqual([{ '*': [{ var: 'row.units' }, 2] }, ['row.qty'], 'row.qty', 'Count {{row.units}} of row.other']);
  });
  const scope = { tableKey: 'cars' };

  test('a column member of a function binding on ANOTHER table stays; one on this table (or a row binding) follows', () => {
    const fn = (bindings: unknown[]) => ({ functionId: 'f', versionId: null, bindings });
    const def = { sections: [{ id: 's', fields: [
      { key: 'qty', column: 'qty' },
      { key: 'calc', type: 'computed', rules: { function: fn([
        { name: 'p', kind: 'lookup', table: 'prices', column: 'qty', filters: [{ column: 'qty', op: 'gt', value: 1 }] },
        { name: 'c', kind: 'lookup', table: 'cars', column: 'qty', filters: [{ column: 'qty', op: 'gt', value: 1 }] },
        { name: 'r', kind: 'row', column: 'qty' },
      ]) } },
    ] }] };
    const out = rewriteFormDefinition(def, 'qty', 'units', scope) as typeof def;
    const f = out.sections[0]!.fields as unknown as { column?: string; rules?: { function: { bindings: Record<string, unknown>[] } } }[];
    expect(f[0]!.column).toBe('units');
    const [p, c, r] = f[1]!.rules!.function.bindings;
    expect([p, c, r]).toEqual([
      { name: 'p', kind: 'lookup', table: 'prices', column: 'qty', filters: [{ column: 'qty', op: 'gt', value: 1 }] },
      { name: 'c', kind: 'lookup', table: 'cars', column: 'units', filters: [{ column: 'units', op: 'gt', value: 1 }] },
      { name: 'r', kind: 'row', column: 'units' },
    ]);
  });

  test('a display rules.path and the values of a verification rules.inputs follow', () => {
    const def = { sections: [{ id: 's', fields: [
      { key: 'shown', type: 'display', rules: { path: 'row.qty' } },
      { key: 'other', type: 'display', rules: { path: 'row.qty_x' } },
      { key: 'v', type: 'verification', rules: { operation: 'c.op', inputs: { n: '{{row.qty}}', fixed: 'row.qty_literal', deep: { a: ['{{row.qty}} units'] } } } },
    ] }] };
    const out = rewriteFormDefinition(def, 'qty', 'units', scope) as typeof def;
    const f = out.sections[0]!.fields as unknown as { rules: Record<string, unknown> }[];
    expect([f[0]!.rules.path, f[1]!.rules.path, f[2]!.rules.inputs]).toEqual(['row.units', 'row.qty_x', { n: '{{row.units}}', fixed: 'row.qty_literal', deep: { a: ['{{row.units}} units'] } }]);
  });

  test('link_filter of a link field to this table names its columns as bare vars; form.<field> reads and other tables stay; on another table\'s form only link_filter follows', () => {
    const def = { sections: [{ id: 's', fields: [
      { key: 'car', column: 'car_id', rules: { table: 'cars', link_filter: { and: [{ '==': [{ var: 'qty' }, { var: 'form.qty' }] }, { in: [{ var: ['qty'] }, ['a']] }] } } },
      { key: 'p', column: 'qty', rules: { table: 'prices', link_filter: { '==': [{ var: 'qty' }, 1] } } },
      { key: 'q', column: 'qty' },
    ] }] };
    const own = rewriteFormDefinition(def, 'qty', 'units', { tableKey: 'cars' }) as typeof def;
    const f = own.sections[0]!.fields as unknown as { column: string; rules?: { link_filter: unknown } }[];
    expect(f[0]!.rules!.link_filter).toEqual({ and: [{ '==': [{ var: 'units' }, { var: 'form.qty' }] }, { in: [{ var: ['units'] }, ['a']] }] });
    expect(f[1]!.rules!.link_filter).toEqual({ '==': [{ var: 'qty' }, 1] });
    expect([f[1]!.column, f[2]!.column]).toEqual(['units', 'units']);
    // a form of ANOTHER table: its own `column` members are that table's columns
    const other = rewriteFormDefinition(def, 'qty', 'units', { tableKey: 'cars', ownTable: false }) as typeof def;
    const g = other.sections[0]!.fields as unknown as { column: string; rules?: { link_filter: unknown } }[];
    expect([g[0]!.rules!.link_filter, g[1]!.rules!.link_filter, g[1]!.column, g[2]!.column]).toEqual([
      { and: [{ '==': [{ var: 'units' }, { var: 'form.qty' }] }, { in: [{ var: ['units'] }, ['a']] }] },
      { '==': [{ var: 'qty' }, 1] },
      'qty',
      'qty',
    ]);
  });
  test('the CLI package and the server rewrite the same strings the same way (one case table)', () => {
    const cases: [string, string][] = [
      ['row.qty', 'row.units'],
      ['{{row.qty}} units', '{{row.units}} units'],
      ['$.row.qty', '$.row.units'],
      ['xrow.qty', 'xrow.qty'],
      ['a.row.qty', 'a.row.qty'],
      ['row.qty_x', 'row.qty_x'],
      ['row.qty.sub', 'row.units.sub'],
      ['row.qty+row.qty', 'row.units+row.units'],
    ];
    for (const [input, want] of cases) {
      const holder = { v: input };
      rewriteRowText(holder, 'qty', 'units');
      expect([input, rewriteRowRefs(input, 'qty', 'units'), holder.v]).toEqual([input, want, want]);
    }
  });

  test('whole-file parity: with skipProse the CLI leaves labels and descriptions, and rewrites the members the server rewrites by name', () => {
    const file = () => ({ label: 'Shows row.qty', description: 'row.qty is the count', condition: { '>': [{ var: 'row.qty' }, 1] }, scope: 'row.qty > 1', map: { x: '$.row.qty' } });
    const cli = file();
    rewriteRowText(cli, 'qty', 'units', '', true);
    const server = file();
    for (const k of ['condition', 'scope', 'map'] as const) (server as Record<string, unknown>)[k] = rewriteRowRefs(server[k], 'qty', 'units');
    expect(cli).toEqual(server);
    expect(cli.label).toBe('Shows row.qty');
  });

  describe('forms of review round 3', () => {
    const scope = { tableKey: 'cars', tableId: 'T-1', linkKeys: ['car'] };
    const field = (f: Record<string, unknown>) => ({ sections: [{ fields: [f] }] });
    const lf = { '==': [{ var: 'amount' }, 1] };
    const lf2 = { '==': [{ var: 'qty' }, 1] };

    test('a bound link field (no rules.table) follows through its link column; a link column to another table does not', () => {
      expect(rewriteFormDefinition(field({ key: 'c', column: 'car', rules: { link_filter: lf } }), 'amount', 'qty', { ...scope, ownTable: false })).toEqual(field({ key: 'c', column: 'car', rules: { link_filter: lf2 } }));
      expect(rewriteFormDefinition(field({ key: 'c', column: 'thing', rules: { link_filter: lf } }), 'amount', 'qty', { ...scope, ownTable: false })).toEqual(field({ key: 'c', column: 'thing', rules: { link_filter: lf } }));
    });

    test('a rules.table that is the table id follows; an explicit rules.table of another table wins over the column', () => {
      expect(rewriteFormDefinition(field({ key: 'c', column: 'zzz', rules: { table: 'T-1', link_filter: lf } }), 'amount', 'qty', { ...scope, ownTable: false })).toEqual(field({ key: 'c', column: 'zzz', rules: { table: 'T-1', link_filter: lf2 } }));
      expect(rewriteFormDefinition(field({ key: 'c', column: 'car', rules: { table: 'other', link_filter: lf } }), 'amount', 'qty', { ...scope, ownTable: false })).toEqual(field({ key: 'c', column: 'car', rules: { table: 'other', link_filter: lf } }));
    });

    test('binding templates (expr, filters[].value) follow in an own form; a lookup binding of this table follows in a form of another table, its own column stays', () => {
      const fn = { functionId: 'f', bindings: [{ name: 'p', kind: 'lookup', table: 'prices', column: 'amount', expr: '{{row.amount}}', filters: [{ column: 'amount', value: '{{row.amount}}' }] }] };
      const own = rewriteFormDefinition(field({ key: 'x', rules: { function: fn } }), 'amount', 'qty', { tableKey: 'cars' }) as { sections: { fields: { rules: { function: typeof fn } }[] }[] };
      expect(own.sections[0]!.fields[0]!.rules.function.bindings[0]).toEqual({ name: 'p', kind: 'lookup', table: 'prices', column: 'amount', expr: '{{row.qty}}', filters: [{ column: 'amount', value: '{{row.qty}}' }] });
      const lookup = { functionId: 'f', bindings: [{ name: 'p', kind: 'lookup', table: 'cars', column: 'amount', expr: '{{row.amount}}', filters: [{ column: 'amount', value: 1 }] }] };
      const other = rewriteFormDefinition(field({ key: 'amount', column: 'amount', rules: { function: lookup } }), 'amount', 'qty', { ...scope, ownTable: false }) as { sections: { fields: { column: string; rules: { function: typeof lookup } }[] }[] };
      const fld = other.sections[0]!.fields[0]!;
      // the form's own column and its own `row.amount` template are not this table's
      expect([fld.column, fld.rules.function.bindings[0]]).toEqual(['amount', { name: 'p', kind: 'lookup', table: 'cars', column: 'qty', expr: '{{row.amount}}', filters: [{ column: 'qty', value: 1 }] }]);
    });
  });
});
