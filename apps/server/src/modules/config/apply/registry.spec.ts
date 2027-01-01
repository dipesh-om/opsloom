import type { Change, ObjectKind } from '@wb/config-format';
import { REGISTRY, SUPPORTED_KINDS, UNSUPPORTED_KINDS } from './registry';

const change = (kind: ObjectKind, op: Change['op'] = 'add'): Change => ({ op, id: `${kind}:x`, kind, key: 'x' });

describe('[platform] kind applier registry', () => {
  it('supports exactly the kinds of this slice', () => {
    expect([...SUPPORTED_KINDS].sort()).toEqual([
      'accessTest', 'attribute', 'column', 'connector', 'form', 'function', 'inflow', 'module', 'operation', 'report', 'role', 'rows', 'rule', 'settings', 'state', 'table', 'tableAccess', 'transition', 'view', 'workflow',
    ]);
  });

  it('has an applier for every kind a diff can produce (states and transitions travel inside their workflow)', () => {
    for (const k of SUPPORTED_KINDS.filter((x) => x !== 'state' && x !== 'transition')) expect(REGISTRY.get(k)?.kind).toBe(k);
  });

  it('names every other kind as unsupported, with the slice that will take it', () => {
    expect(Object.keys(UNSUPPORTED_KINDS).sort()).toEqual(['environment']);
    expect(UNSUPPORTED_KINDS.environment).toBe('never');
  });

  it('every object kind is either supported or unsupported, never both and never neither', () => {
    const all: ObjectKind[] = [
      'settings', 'attribute', 'role', 'table', 'column', 'tableAccess', 'view', 'rows', 'workflow', 'form', 'function', 'rule', 'report',
      'connector', 'operation', 'inflow', 'accessTest', 'module', 'state', 'transition', 'environment',
    ];
    for (const k of all) expect(SUPPORTED_KINDS.includes(k) !== k in UNSUPPORTED_KINDS).toBe(true);
    expect(SUPPORTED_KINDS.length + Object.keys(UNSUPPORTED_KINDS).length).toBe(all.length);
  });

  it.each(['environment'] as const)(
    'refuses a change of the unsupported kind %s, naming the kind only',
    (kind) => {
      expect(REGISTRY.refusal([change('table'), change(kind, 'change')])).toEqual([kind]);
    },
  );

  it('lists each unsupported kind once, sorted, and nothing when every change is supported', () => {
    expect(REGISTRY.refusal([change('rows'), change('environment'), change('environment', 'remove'), change('table'), change('form'), change('workflow')])).toEqual(['environment']);
    expect(REGISTRY.refusal([change('inflow'), change('connector'), change('operation', 'change')])).toEqual([]);
    expect(REGISTRY.refusal([change('table'), change('column'), change('view', 'remove')])).toEqual([]);
  });

  it('the integration kinds have appliers, and a removal, a rename or a bare operation change is refused by code', () => {
    const c = REGISTRY.get('connector')!;
    const none = { current: {} as never, desired: { connectors: {} } as never };
    expect(c.unsupported!(change('connector', 'remove'), none)).toBe('integration_removal_unsupported');
    expect(c.unsupported!(change('connector', 'rename'), none)).toBe('connector_rename');
    expect(REGISTRY.get('inflow')!.unsupported!(change('inflow', 'remove'), none)).toBe('integration_removal_unsupported');
    expect(REGISTRY.get('inflow')!.unsupported!(change('inflow', 'rename'), none)).toBe('inflow_rename');
    expect(REGISTRY.get('operation')!.unsupported!(change('operation', 'change'), none)).toBe('operation_change_unsupported');
  });

  it('rows have an applier, and a rows change is never an unsupported kind', () => {
    expect(REGISTRY.get('rows')?.kind).toBe('rows');
    expect(REGISTRY.refusal([{ ...change('rows'), rows: { added: ['gold'], changed: [], removed: [] } }])).toEqual([]);
    expect(REGISTRY.refusal([{ ...change('rows'), rows: { added: [], changed: [], removed: [] } }])).toEqual([]);
  });
});
