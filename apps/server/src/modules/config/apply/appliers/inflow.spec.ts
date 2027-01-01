import type { InflowBundle } from '@wb/config-format';
import { PlatformError } from '../../../../common/errors';
import type { ApplyEnv } from '../kind-applier';
import { syncFields } from './inflow';

/** An env that knows two tables: instalments (a link `drawdown` to drawdowns) and drawdowns (`reference`). Ids are `<table>.<column>`. */
const env = (linkTable: string | null = 'drawdowns'): ApplyEnv =>
  ({
    st: {
      desired: { tables: { instalments: { table: { columns: [{ key: 'drawdown', ...(linkTable ? { link: { table: linkTable } } : {}) }] } } } },
      ids: { functions: new Map() },
      columnId: (t: string, c: string) => `${t}.${c}`,
      tableId: (t: string) => `id:${t}`,
    },
  }) as unknown as ApplyEnv;

const bundle = (matchBy?: string): InflowBundle =>
  ({
    sync: { name: 'S', table: 'instalments', stream: 's', params: {}, filters: null, trigger: 'manual', scheduleCron: null, upsertKey: null, mode: 'full', cursorField: null, onDelete: 'ignore', enabled: true },
    mapping: { mapping: [{ source: '$.d', column: 'drawdown', ...(matchBy ? { matchBy } : {}) }] },
  }) as unknown as InflowBundle;

describe('[platform] apply of a mapping row\'s matchBy', () => {
  test('the match column key becomes the id of that column on the linked table', () => {
    expect(syncFields(bundle('reference'), env()).mapping).toEqual([{ source: '$.d', columnId: 'instalments.drawdown', matchBy: { columnId: 'drawdowns.reference' } }]);
  });

  test('a row without matchBy stays without one', () => {
    expect(syncFields(bundle(), env()).mapping).toEqual([{ source: '$.d', columnId: 'instalments.drawdown' }]);
  });

  test('matchBy on a column that is not a link is refused (match_by_not_link)', () => {
    try {
      syncFields(bundle('reference'), env(null));
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect(e).toMatchObject({ code: 'invalid_config', details: { reason: 'match_by_not_link' } });
    }
  });
});
