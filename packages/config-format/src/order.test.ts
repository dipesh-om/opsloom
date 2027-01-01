import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Change } from './diff.ts';
import { RANK, orderChanges } from './order.ts';
import type { ObjectKind } from './model.ts';

const ch = (op: Change['op'], kind: ObjectKind, key: string): Change => ({ op, id: `${kind}:${key}`, kind, key });
const ids = (l: Change[]) => l.map((c) => `${c.op}:${c.id}`);

describe('[platform] orderChanges', () => {
  it('order: function add precedes workflow change that uses it; column remove comes after the workflow change that stops using it', () => {
    const out = orderChanges([ch('change', 'workflow', 'w'), ch('remove', 'column', 't.c'), ch('add', 'function', 'f')]);
    assert.deepEqual(ids(out), ['add:function:f', 'change:workflow:w', 'remove:column:t.c']);
  });

  it('adds follow the rank order and removes come after, in reverse rank', () => {
    const kinds: ObjectKind[] = ['accessTest', 'view', 'tableAccess', 'report', 'workflow', 'form', 'rule', 'function', 'inflow', 'connector', 'rows', 'column', 'table', 'settings', 'attribute', 'role'];
    const adds = orderChanges(kinds.map((k) => ch('add', k, 'x')));
    assert.deepEqual(adds.map((c) => c.kind), ['role', 'attribute', 'settings', 'table', 'column', 'rows', 'connector', 'inflow', 'function', 'rule', 'form', 'workflow', 'report', 'tableAccess', 'view', 'accessTest']);
    const mixed = orderChanges([ch('remove', 'role', 'r'), ch('add', 'role', 'q'), ch('remove', 'workflow', 'w'), ch('remove', 'table', 't'), ch('remove', 'column', 't.c'), ch('rename', 'form', 'f')]);
    assert.deepEqual(ids(mixed), ['add:role:q', 'rename:form:f', 'remove:workflow:w', 'remove:column:t.c', 'remove:table:t', 'remove:role:r']);
  });

  it('ties sort by id and input order does not matter', () => {
    const l = [ch('add', 'form', 'b'), ch('add', 'form', 'a'), ch('remove', 'form', 'a'), ch('remove', 'form', 'b')];
    const out = ids(orderChanges(l));
    assert.deepEqual(out, ['add:form:a', 'add:form:b', 'remove:form:b', 'remove:form:a']);
    assert.deepEqual(ids(orderChanges([...l].reverse())), out);
  });

  it('every ObjectKind has an apply rank', () => {
    // a Record<ObjectKind, true> literal fails tsc when a kind is added to ObjectKind and missing here
    const all: Record<ObjectKind, true> = {
      settings: true, attribute: true, role: true, table: true, column: true, tableAccess: true, view: true, rows: true, workflow: true, form: true, function: true,
      rule: true, report: true, connector: true, operation: true, inflow: true, accessTest: true, module: true, state: true, transition: true, environment: true,
    };
    assert.deepEqual(Object.keys(RANK).sort(), Object.keys(all).sort());
    for (const [k, r] of Object.entries(RANK)) assert.ok(Number.isFinite(r), `${k} has a finite rank`);
  });

  it('modules apply before the roles and tables that reference them; states and transitions after their workflow', () => {
    const out = orderChanges([ch('add', 'transition', 'w.t'), ch('add', 'state', 'w.s'), ch('add', 'workflow', 'w'), ch('add', 'table', 't'), ch('add', 'role', 'r'), ch('add', 'module', 'm')]);
    assert.deepEqual(out.map((c) => c.kind), ['module', 'role', 'table', 'workflow', 'state', 'transition']);
  });
});
