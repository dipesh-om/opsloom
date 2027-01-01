import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { AccessService } from '../access/access.service';
import { colId, definition, ref, reportMetas, tableId } from './compiler/fixtures';
import { ReportBuilder } from './report-builder';

// (#141 review, missing test 3) a refresh after a column became hidden to the owner fails instead of baking the column in.
const metas = reportMetas();
const tx = {} as Transaction<DB>;
const OWNER = 'u-owner';

/** An AccessService that answers per table: the owner's actions and the column keys hidden to them. */
function builderWith(perTable: Record<string, { actions: string[]; hidden: string[] }>): ReportBuilder {
  const access = {
    actorForUserIn: async (_tx: unknown, _ws: string, userId: string) => ({ kind: 'user', userId, roles: ['member'], attributes: {} }),
    effectiveAccessIn: async (_tx: unknown, _actor: unknown, id: string) => {
      const t = perTable[id] ?? { actions: ['view'], hidden: [] };
      return {
        tableId: id,
        actions: t.actions,
        // like the real map: every column of the table has a level
        columns: Object.fromEntries((metas.get(id)?.table.columns ?? []).map((c) => [c.key, t.hidden.includes(c.key) ? 'hidden' : 'edit'])),
        transitions: {},
        startable: [],
        canManage: false,
        rowPredicate: {},
      };
    },
  } as unknown as AccessService;
  return new ReportBuilder({} as never, {} as never, access, {} as never);
}

const def = definition({
  dimensions: [{ key: 'n', label: 'N', ref: ref('orders', 'note') }],
  filters: [{ column: colId('orders', 'amount'), op: 'gt', value: 1 }],
});
const check = (b: ReportBuilder, d = def) => b.assertOwnerAccess(tx, 'ws', OWNER, d, metas);

describe('[reports] the owner is re-checked on build and refresh', () => {
  test('passes while the owner can view the tables and read the columns', async () => {
    await expect(check(builderWith({}))).resolves.toBeUndefined();
  });

  test('a column that became hidden to the owner (dimension or filter) fails the refresh and names it', async () => {
    const orders = tableId('orders');
    await expect(check(builderWith({ [orders]: { actions: ['view'], hidden: ['note'] } }))).rejects.toMatchObject({
      code: 'forbidden',
      message: expect.stringContaining('note'),
    });
    await expect(check(builderWith({ [orders]: { actions: ['view'], hidden: ['amount'] } }))).rejects.toMatchObject({ code: 'forbidden' });
  });

  test('a column the report does not read being hidden does not matter', async () => {
    await expect(check(builderWith({ [tableId('orders')]: { actions: ['view'], hidden: ['hub'] } }))).resolves.toBeUndefined();
  });

  test('an owner who lost view on a table (or was removed) fails', async () => {
    await expect(check(builderWith({ [tableId('orders')]: { actions: [], hidden: [] } }))).rejects.toMatchObject({ code: 'forbidden' });
  });

  test('a hidden column of a joined table fails too', async () => {
    const joined = definition({
      joins: [{ as: 'hub', from: 'source', linkColumnId: colId('orders', 'hub'), tableId: tableId('hubs') }],
      dimensions: [{ key: 'h', label: 'H', ref: ref('hubs', 'name', 'hub') }],
    });
    await expect(check(builderWith({ [tableId('hubs')]: { actions: ['view'], hidden: ['name'] } }), joined)).rejects.toMatchObject({ code: 'forbidden' });
  });
});
