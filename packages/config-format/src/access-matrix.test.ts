import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadFixture, withLateFeeUses } from './__fixtures__/load.ts';
import { accessMatrix, accessKey, diffAccess, diffUnmask, unmaskMatrix } from './access-matrix.ts';
import type { PackageModel } from './model.ts';
import { parsePackage } from './parse.ts';

const base = (): PackageModel => parsePackage(loadFixture()).model;
const lvl = (m: PackageModel, role: string, table: string, col: string) => accessMatrix(m).get(accessKey(role, table, col));

describe('[platform] accessMatrix', () => {
  it('derives each role/column level from the table grant: edit, read, status capped at read, an explicit mask kept', () => {
    const m = base();
    assert.equal(lvl(m, 'hub_manager', 'car_handovers', 'reg_no'), 'edit');
    assert.equal(lvl(m, 'hub_manager', 'car_handovers', 'status'), 'read');
    assert.equal(lvl(m, 'driver', 'car_handovers', 'reg_no'), 'read');
    assert.equal(lvl(m, 'driver', 'car_handovers', 'driver_phone'), 'masked');
    assert.equal(lvl(m, 'hub_manager', 'car_handovers', 'driver_phone'), 'edit');
  });

  it('a role with no view action sees every column hidden, whatever its explicit rows say', () => {
    const m = base();
    const g = m.tables['car_handovers']!.access.grants.find((x) => x.role === 'driver')!;
    g.actions = ['create'];
    m.tables['car_handovers']!.access.columns.push({ column: 'reg_no', role: 'driver', level: 'edit' });
    for (const c of m.tables['car_handovers']!.table.columns) assert.equal(lvl(m, 'driver', 'car_handovers', c.key), 'hidden');
  });

  it('a role without a table grant falls back to its module grant; a table grant replaces the module grant whole', () => {
    const m = base();
    // fee_schemes has a grant for hub_manager (view): that wins over the module's edit+view
    assert.equal(lvl(m, 'hub_manager', 'fee_schemes', 'daily_fee'), 'read');
    // no table grant for hub_manager on car_handovers: the module grant (edit, view) applies
    m.tables['car_handovers']!.access.grants = m.tables['car_handovers']!.access.grants.filter((g) => g.role !== 'hub_manager');
    assert.equal(lvl(m, 'hub_manager', 'car_handovers', 'reg_no'), 'edit');
    // a role with neither is hidden everywhere
    assert.equal(lvl(m, 'driver', 'fee_schemes', 'daily_fee'), 'hidden');
  });

  it('a masked row on a column that cannot be masked (a status column, a calculated one) is hidden', () => {
    const m = withLateFeeUses(base());
    m.tables['car_handovers']!.access.columns.push({ column: 'status', role: 'driver', level: 'masked' }, { column: 'late_fee', role: 'driver', level: 'masked' });
    assert.equal(lvl(m, 'driver', 'car_handovers', 'status'), 'hidden');
    assert.equal(lvl(m, 'driver', 'car_handovers', 'late_fee'), 'hidden');
  });

  it('a calculated column is never more visible than the columns it reads, transitively', () => {
    const m = withLateFeeUses(base());
    assert.equal(lvl(m, 'driver', 'car_handovers', 'late_fee'), 'read');
    m.tables['car_handovers']!.access.columns.push({ column: 'days_late', role: 'driver', level: 'hidden' });
    assert.equal(lvl(m, 'driver', 'car_handovers', 'late_fee'), 'hidden');
    assert.equal(lvl(m, 'hub_manager', 'car_handovers', 'late_fee'), 'edit');
    // a read that is masked caps the calc to hidden too (the resolver shows a masked read as hidden to the cap)
    const m2 = withLateFeeUses(base());
    m2.tables['car_handovers']!.access.columns.push({ column: 'days_late', role: 'driver', level: 'masked' });
    assert.equal(lvl(m2, 'driver', 'car_handovers', 'days_late'), 'masked');
    assert.equal(lvl(m2, 'driver', 'car_handovers', 'late_fee'), 'hidden');
  });

  it('duplicate explicit rows for one role and column resolve to the lower level (fail closed)', () => {
    const m = base();
    m.tables['car_handovers']!.access.columns.push({ column: 'notes', role: 'driver', level: 'edit' }, { column: 'notes', role: 'driver', level: 'hidden' });
    assert.equal(lvl(m, 'driver', 'car_handovers', 'notes'), 'hidden');
  });

  it('keys named like Object.prototype members are ordinary keys', () => {
    const m = base();
    const t = m.tables['car_handovers']!.table;
    t.columns.push({ ...t.columns.find((c) => c.key === 'notes')!, key: 'constructor' });
    assert.equal(lvl(m, 'driver', 'car_handovers', 'constructor'), 'read');
    assert.equal(lvl(m, 'driver', 'car_handovers', 'nope'), undefined);
  });
});

describe('[platform] diffAccess', () => {
  it('identical models have no access change', () => {
    assert.deepEqual(diffAccess(base(), base()), []);
  });

  it('removing an edit grant reports a loss per column, from edit to read, in a stable order', () => {
    const des = base();
    des.tables['car_handovers']!.access.grants.find((g) => g.role === 'hub_manager')!.actions = ['assign', 'view'];
    const d = diffAccess(base(), des);
    assert.ok(d.length > 0);
    assert.ok(d.every((x) => x.role === 'hub_manager' && x.table === 'car_handovers' && x.from === 'edit' && x.to === 'read'));
    assert.ok(d.some((x) => x.column === 'reg_no'));
    assert.equal(d.some((x) => x.column === 'status'), false, 'status was read before and after');
    assert.deepEqual(d, [...d].sort((a, b) => (a.column! < b.column! ? -1 : 1)));
  });

  it('a new explicit column grant is a gain; the removed one is a loss back', () => {
    const des = base();
    des.tables['car_handovers']!.access.columns.push({ column: 'notes', role: 'driver', level: 'hidden' });
    assert.deepEqual(diffAccess(base(), des), [{ role: 'driver', table: 'car_handovers', column: 'notes', from: 'read', to: 'hidden' }]);
    assert.deepEqual(diffAccess(des, base()), [{ role: 'driver', table: 'car_handovers', column: 'notes', from: 'hidden', to: 'read' }]);
  });

  it('a column or role that disappears is a loss to hidden; one that appears is a gain from hidden', () => {
    const des = base();
    des.tables['car_handovers']!.table.columns = des.tables['car_handovers']!.table.columns.filter((c) => c.key !== 'notes');
    const lost = diffAccess(base(), des);
    assert.deepEqual(lost.map((x) => `${x.role}|${x.column}|${x.from}>${x.to}`).sort(), ['driver|notes|read>hidden', 'hub_manager|notes|edit>hidden']);
    const gained = diffAccess(des, base());
    assert.ok(gained.every((x) => x.from === 'hidden'));
  });
});

describe('[platform] unmask', () => {
  it('unmaskMatrix lists role/table/column only for a role holding unmask_data on a column it sees masked', () => {
    const m = base();
    assert.equal(unmaskMatrix(m).size, 0);
    m.roles['driver']!.permissions = ['unmask_data'];
    assert.deepEqual([...unmaskMatrix(m)], [accessKey('driver', 'car_handovers', 'driver_phone')]);
  });

  it('granting unmask_data is a gain; revoking it is a loss; the level diff stays empty', () => {
    const des = base();
    des.roles['driver']!.permissions = ['unmask_data'];
    assert.deepEqual(diffAccess(base(), des), []);
    assert.deepEqual(diffUnmask(base(), des), { gained: [{ role: 'driver', table: 'car_handovers', column: 'driver_phone' }], lost: [] });
    assert.deepEqual(diffUnmask(des, base()), { gained: [], lost: [{ role: 'driver', table: 'car_handovers', column: 'driver_phone' }] });
  });

  it('a column that stops being masked for a role that holds unmask_data is an unmask loss, not a gain', () => {
    const cur = base();
    cur.roles['driver']!.permissions = ['unmask_data'];
    const des = base();
    des.roles['driver']!.permissions = ['unmask_data'];
    des.tables['car_handovers']!.access.columns = [];
    assert.deepEqual(diffUnmask(cur, des), { gained: [], lost: [{ role: 'driver', table: 'car_handovers', column: 'driver_phone' }] });
  });
});
