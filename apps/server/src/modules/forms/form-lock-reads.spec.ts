import { formLockReadWarnings } from './form-lock-reads';

const fn = (bindings: unknown[]) => ({ functionId: 'f', versionId: null, bindings });
const def = (field: Record<string, unknown>) => ({ sections: [{ key: 's', fields: [field, { key: 'g', type: 'group', fields: [{ key: 'inner', type: 'computed', rules: { function: fn([{ name: 'r', kind: 'row' }]) } }] }] }] });
const hidden = new Map([['review', new Set(['price', 'total'])]]);

describe('[forms] formLockReadWarnings (D13)', () => {
  it('names the field, the columns and the state of a computed field whose function reads the row', () => {
    const w = formLockReadWarnings(def({ key: 'margin', type: 'computed', rules: { function: fn([{ name: 'r', kind: 'row' }]) } }), hidden);
    expect(w.map((x) => x.path)).toEqual(['fields.margin', 'fields.inner']); // a group's sub-field counts too
    expect(w[0]!.message).toContain("'margin'");
    expect(w[0]!.message).toContain("'review' (price, total)");
    expect(w[0]!.message).toContain('read_as: workflow');
  });
  it('counts a binding expression on row.<column> as a read of the row', () => {
    const w = formLockReadWarnings(def({ key: 'x', type: 'computed', rules: { function: fn([{ name: 'v', kind: 'form', expr: 'row.price' }]) } }), hidden);
    expect(w.map((x) => x.path)).toContain('fields.x');
  });
  it('is silent for a function that does not read the row, a non-computed field, and states that hide nothing', () => {
    const noRow = { key: 'a', type: 'computed', rules: { function: fn([{ name: 'v', kind: 'form' }]) } };
    expect(formLockReadWarnings({ sections: [{ fields: [noRow, { key: 'b', type: 'text' }] }] }, hidden)).toEqual([]);
    expect(formLockReadWarnings(def({ key: 'm', type: 'computed', rules: { function: fn([{ name: 'r', kind: 'row' }]) } }), new Map())).toEqual([]);
    expect(formLockReadWarnings(null, hidden)).toEqual([]);
  });
});
