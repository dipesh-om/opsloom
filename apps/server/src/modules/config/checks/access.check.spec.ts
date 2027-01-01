import type { Change, PackageModel } from '@wb/config-format';
import { accessCheck } from './access.check';
import type { CheckInput } from '../plan/checks';

/** One table `cars` (columns plate, phone), roles `driver` and `clerk`; fictional. */
const model = (over: { driverActions?: string[]; columns?: { column: string; role: string; level: string }[]; unmask?: string[] } = {}): PackageModel =>
  ({
    roles: {
      driver: { key: 'driver', name: 'Driver', permissions: over.unmask ?? [] },
      clerk: { key: 'clerk', name: 'Clerk', permissions: [] },
    },
    tables: {
      cars: {
        table: { key: 'cars', module: 'ops', columns: [{ key: 'plate', type: 'text' }, { key: 'phone', type: 'phone' }] },
        access: { grants: [{ role: 'driver', actions: over.driverActions ?? ['view'] }, { role: 'clerk', actions: ['view', 'edit'] }], columns: over.columns ?? [] },
      },
    },
  }) as unknown as PackageModel;

const run = (current: PackageModel, desired: PackageModel, changes: Change[] = []) => accessCheck.run({ current, desired, changes } as unknown as CheckInput);
const masked = (role = 'driver') => [{ column: 'phone', role, level: 'masked' as const }];
const renameTable = (m: PackageModel, from: string, to: string): PackageModel => {
  const c = JSON.parse(JSON.stringify(m)) as PackageModel;
  c.tables[to] = { ...c.tables[from]!, table: { ...c.tables[from]!.table, key: to } };
  delete c.tables[from];
  return c;
};

describe('[platform] plan access check', () => {
  it('no access change: no finding', async () => {
    expect(await run(model(), model())).toEqual([]);
  });

  it('removing an edit grant is one access_loss warning per column, naming role, table and column', async () => {
    const f = await run(model({ driverActions: ['edit', 'view'] }), model({ driverActions: ['view'] }));
    expect(f.map((x) => [x.verdict, x.code, x.objectId])).toEqual([
      ['warns', 'access_loss', 'column:cars.phone'],
      ['warns', 'access_loss', 'column:cars.plate'],
    ]);
    expect(f.every((x) => x.check === 'access' && x.message.includes('driver'))).toBe(true);
  });

  it('a column that becomes more visible is access_gain', async () => {
    const f = await run(model({ columns: [{ column: 'plate', role: 'driver', level: 'hidden' }] }), model());
    expect(f.map((x) => [x.verdict, x.code, x.objectId])).toEqual([['warns', 'access_gain', 'column:cars.plate']]);
  });

  it('granting unmask_data where the role sees a masked column blocks with unmask_widened', async () => {
    const masked = [{ column: 'phone', role: 'driver', level: 'masked' }];
    const f = await run(model({ columns: masked }), model({ columns: masked, unmask: ['unmask_data'] }));
    expect(f.map((x) => [x.verdict, x.code, x.objectId])).toEqual([['blocks', 'unmask_widened', 'column:cars.phone']]);
  });

  it('a masked column unmasking by level change is a gain, not an unmask block, unless the role can unmask', async () => {
    const masked = [{ column: 'phone', role: 'driver', level: 'masked' }];
    expect((await run(model({ columns: masked }), model())).map((x) => x.code)).toEqual(['access_gain']);
  });

  it('masking a read column for a role that already holds unmask_data is a loss, not unmask_widened', async () => {
    const f = await run(model({ unmask: ['unmask_data'] }), model({ unmask: ['unmask_data'], columns: [{ column: 'phone', role: 'driver', level: 'masked' }] }));
    expect(f.map((x) => [x.verdict, x.code, x.objectId])).toEqual([['warns', 'access_loss', 'column:cars.phone']]);
  });

  it('a role that gains unmask_data while the column was already masked still blocks', async () => {
    const masked = [{ column: 'phone', role: 'driver', level: 'masked' }];
    const f = await run(model({ columns: masked }), model({ columns: masked, unmask: ['unmask_data'] }));
    expect(f.map((x) => x.code)).toEqual(['unmask_widened']);
  });

  it('a column hidden for a role that holds unmask_data and becomes masked reveals something new: blocks', async () => {
    const f = await run(model({ unmask: ['unmask_data'], columns: [{ column: 'phone', role: 'driver', level: 'hidden' }] }), model({ unmask: ['unmask_data'], columns: [{ column: 'phone', role: 'driver', level: 'masked' }] }));
    expect(f.map((x) => [x.verdict, x.code])).toEqual([['warns', 'access_gain'], ['blocks', 'unmask_widened']]);
  });

  it('a table that is new to the workspace holds no data to reveal: a masked column for a role with unmask_data does not block', async () => {
    const empty = { roles: model().roles, tables: {} } as unknown as PackageModel;
    const add: Change = { op: 'add', id: 'table:cars', kind: 'table', key: 'cars' };
    const f = await run(empty, model({ unmask: ['unmask_data'], columns: [{ column: 'phone', role: 'driver', level: 'masked' }] }), [add]);
    expect(f.filter((x) => x.verdict === 'blocks')).toEqual([]);
  });

  it('removing unmask_data from a role that sees a masked column warns unmask_lost', async () => {
    const masked = [{ column: 'phone', role: 'driver', level: 'masked' }];
    const f = await run(model({ columns: masked, unmask: ['unmask_data'] }), model({ columns: masked }));
    expect(f.map((x) => [x.verdict, x.code, x.objectId])).toEqual([['warns', 'unmask_lost', 'column:cars.phone']]);
  });

  it('adding a hidden column row for a role warns access_loss on that column only', async () => {
    const f = await run(model(), model({ columns: [{ column: 'plate', role: 'driver', level: 'hidden' }] }));
    expect(f.map((x) => [x.verdict, x.code, x.objectId])).toEqual([['warns', 'access_loss', 'column:cars.plate']]);
  });

  it('findings carry only role, table, column and level keys', async () => {
    const f = await run(model({ driverActions: ['edit', 'view'], unmask: ['unmask_data'] }), model({ columns: [{ column: 'phone', role: 'driver', level: 'masked' }] }));
    expect(f.length).toBeGreaterThan(0);
    const allowed = new Set(['role', 'driver', 'clerk', 'cars', 'plate', 'phone', 'goes', 'from', 'to', 'edit', 'read', 'masked', 'hidden', 'can', 'now', 'reveal', 'this', 'masked', 'column', 'no', 'longer', 'reveals', 'loses']);
    for (const x of f) {
      for (const w of x.message.toLowerCase().split(/[^a-z_]+/).filter(Boolean)) expect(allowed).toContain(w);
    }
  });

  it('renaming a table while masking a column for a role that holds unmask_data blocks unmask_widened', async () => {
    const cur = model({ unmask: ['unmask_data'], columns: [{ column: 'phone', role: 'driver', level: 'hidden' }] });
    const des = renameTable(model({ unmask: ['unmask_data'], columns: masked() }), 'cars', 'vehicles');
    const rename: Change = { op: 'rename', id: 'table:vehicles', kind: 'table', key: 'vehicles', fromKey: 'cars' };
    const f = await run(cur, des, [rename]);
    expect(f.filter((x) => x.verdict === 'blocks').map((x) => [x.code, x.objectId])).toEqual([['unmask_widened', 'column:vehicles.phone']]);
  });

  it('renaming a table that a role already reveals does not block', async () => {
    const cur = model({ unmask: ['unmask_data'], columns: masked() });
    const des = renameTable(cur, 'cars', 'vehicles');
    const rename: Change = { op: 'rename', id: 'table:vehicles', kind: 'table', key: 'vehicles', fromKey: 'cars' };
    expect((await run(cur, des, [rename])).filter((x) => x.verdict === 'blocks' || x.code === 'unmask_lost')).toEqual([]);
  });

  it('renaming a masked column that a role with unmask_data already reveals yields no unmask_widened', async () => {
    const cur = model({ unmask: ['unmask_data'], columns: masked() });
    const des = JSON.parse(JSON.stringify(cur)) as PackageModel;
    des.tables['cars']!.table.columns = des.tables['cars']!.table.columns.map((c) => (c.key === 'phone' ? { ...c, key: 'mobile' } : c));
    des.tables['cars']!.access.columns = [{ column: 'mobile', role: 'driver', level: 'masked' }];
    const rename: Change = { op: 'rename', id: 'column:cars.mobile', kind: 'column', key: 'cars.mobile', fromKey: 'cars.phone' };
    expect((await run(cur, des, [rename])).filter((x) => x.verdict === 'blocks' || x.code === 'unmask_lost')).toEqual([]);
  });

  it('renaming a role that holds unmask_data on a masked column yields no unmask_widened', async () => {
    const cur = model({ unmask: ['unmask_data'], columns: masked() });
    const des = JSON.parse(JSON.stringify(cur)) as PackageModel;
    des.roles['courier'] = { ...des.roles['driver']!, key: 'courier' };
    delete des.roles['driver'];
    des.tables['cars']!.access.grants = des.tables['cars']!.access.grants.map((g) => (g.role === 'driver' ? { ...g, role: 'courier' } : g));
    des.tables['cars']!.access.columns = masked('courier');
    const rename: Change = { op: 'rename', id: 'role:courier', kind: 'role', key: 'courier', fromKey: 'driver' };
    expect((await run(cur, des, [rename])).filter((x) => x.verdict === 'blocks' || x.code === 'unmask_lost')).toEqual([]);
  });
});
