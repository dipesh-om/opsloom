import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import type { ResolvedAccess, TableMeta } from '@wb/types';
import type { PhysicalColumnDTO } from '../tables/table-catalog';
import { hydrateLinkTitlesForRows } from './row-queries';
import { LABELS } from './query/facets';
import { hydrateLinkTitles, type LinkTarget } from './query/row-reader';

// FF7 / D6: one rule for an untitled link target on every path (list/export, detail, facets): the title is trimmed, and
// an empty or whitespace-only title (or a table without a title column) shows the target's display id.

const WS = '0192f000-0000-7000-8000-000000000001';
const SRC = '0192f000-0000-7000-8000-000000000002';
const TGT = '0192f000-0000-7000-8000-000000000003';
const TITLE_COL = '0192f000-0000-7000-8000-000000000004';
const T1 = '0192f000-0000-7000-8000-0000000000a1';
const T2 = '0192f000-0000-7000-8000-0000000000a2';
const T3 = '0192f000-0000-7000-8000-0000000000a3';

function col(key: string, type: string, extra: Partial<PhysicalColumnDTO> = {}): PhysicalColumnDTO {
  return { id: key === 'name' ? TITLE_COL : `id-${key}`, tableId: TGT, key, label: key, type, isSystem: false, deletedAt: null, physicalName: key, linkTableId: type === 'link' ? TGT : null, options: {}, ...extra } as unknown as PhysicalColumnDTO;
}
const meta = (id: string, cols: PhysicalColumnDTO[], titleColumnId: string | null): TableMeta =>
  ({ table: { id, workspaceId: WS, recordPrefix: 'WO', titleColumnId }, schema: 'data_x', physicalName: `t_${id.slice(-1)}`, schemaVersion: 1, columnsByKey: new Map(cols.map((c) => [c.key, c])) }) as unknown as TableMeta;
const access = { actions: ['view'], columns: { name: 'read', vendor: 'read' }, rowPredicate: {} } as unknown as ResolvedAccess;

/** The target table's `select id, row_no, title` answers with these rows; every other statement answers nothing. */
function fakeTx(rows: { id: string; row_no: string; title: string | null }[], seen: string[] = []) {
  class Conn {
    async executeQuery(q: CompiledQuery) {
      seen.push(q.sql);
      return { rows: /private\.assert_schema_version/.test(q.sql) ? rows : [] };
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
  return new Kysely<Record<string, never>>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
  }) as never;
}

const ANSWER = [
  { id: T1, row_no: '12', title: '  Alpha  ' },
  { id: T2, row_no: '7', title: '   ' },
  { id: T3, row_no: '3', title: null },
];
const EXPECTED = new Map([[T1, 'Alpha'], [T2, 'WO-0007'], [T3, 'WO-0003']]); // by target id (the facet labels)
const KEYED = new Map([...EXPECTED].map(([id, t]) => [`${TGT}:${id}`, t])); // by target table + id (the link-title maps)

const target = meta(TGT, [col('name', 'text')], TITLE_COL);
const source = meta(SRC, [col('vendor', 'link')], null);
const recs = [{ vendor: T1 }, { vendor: T2 }, { vendor: T3 }];

describe('[rows] untitled link target shows its display id (FF7 / D6)', () => {
  test('list and export path (hydrateLinkTitles)', async () => {
    const out = await hydrateLinkTitles(fakeTx(ANSWER), source, recs, access, new Map<string, LinkTarget>([[TGT, { meta: target, access }]]));
    expect(out).toEqual(KEYED);
  });

  test('detail path (hydrateLinkTitlesForRows)', async () => {
    const catalog = { load: async () => target };
    const out = await hydrateLinkTitlesForRows(fakeTx(ANSWER), catalog as never, source, recs, async () => access);
    expect(out).toEqual(KEYED);
  });

  test('a target table without a title column shows the display id on both paths', async () => {
    const noTitle = meta(TGT, [], null);
    const ANSWER = [T1, T2, T3].map((id, i) => ({ id, row_no: String([12, 7, 3][i]), title: null })); // no title column: the select yields null
    const list = await hydrateLinkTitles(fakeTx(ANSWER), source, recs, access, new Map<string, LinkTarget>([[TGT, { meta: noTitle, access }]]));
    expect([...list.values()]).toEqual(['WO-0012', 'WO-0007', 'WO-0003']);
    const detail = await hydrateLinkTitlesForRows(fakeTx(ANSWER), { load: async () => noTitle } as never, source, recs, async () => access);
    expect([...detail.values()]).toEqual(['WO-0012', 'WO-0007', 'WO-0003']);
  });

  test('facet labels', async () => {
    const column = col('vendor', 'link');
    const labels = await LABELS.link(fakeTx(ANSWER), { meta: source, column, target: { meta: target, access } } as never, [T1, T2, T3]);
    expect(labels).toEqual(EXPECTED);
  });

  test('a hidden title column or no view on the target gives no entry on any path (no title, no display id)', async () => {
    const hiddenTitle = { ...access, columns: { vendor: 'read' } } as unknown as ResolvedAccess;
    const noView = { ...access, actions: [] } as unknown as ResolvedAccess;
    for (const a of [hiddenTitle, noView]) {
      expect(await hydrateLinkTitles(fakeTx(ANSWER), source, recs, access, new Map<string, LinkTarget>([[TGT, { meta: target, access: a }]]))).toEqual(new Map());
      expect(await hydrateLinkTitlesForRows(fakeTx(ANSWER), { load: async () => target } as never, source, recs, async () => a)).toEqual(new Map());
      const column = col('vendor', 'link');
      expect(await LABELS.link(fakeTx(ANSWER), { meta: source, column, target: { meta: target, access: a } } as never, [T1])).toEqual(new Map());
    }
  });

  test('a table without a title column selects null, never a column', async () => {
    const seen: string[] = [];
    const tx = fakeTx(ANSWER, seen);
    await hydrateLinkTitles(tx, source, recs, access, new Map<string, LinkTarget>([[TGT, { meta: meta(TGT, [], null), access }]]));
    expect(seen.join(' ')).toMatch(/null::text as "title"|null::text as title/);
  });
});

// A row id can repeat across tables (a member may create a row with a given uuid in a table they can see), so the title map is keyed by target table + id.
describe('[rows] [security] link titles of two target tables that share a row id', () => {
  const TG2 = '0192f000-0000-7000-8000-000000000005';
  const targetB = meta(TG2, [col('name', 'text')], TITLE_COL);
  const two = meta(SRC, [col('vendor', 'link'), col('carrier', 'link', { linkTableId: TG2 })], null);
  const txByTable = () => {
    class Conn {
      async executeQuery(q: CompiledQuery) {
        const title = q.sql.includes('"t_3"') ? 'Alpha' : q.sql.includes('"t_5"') ? 'Beta' : null;
        return { rows: /private\.assert_schema_version/.test(q.sql) && title ? [{ id: T1, row_no: '1', title }] : [] };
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
    return new Kysely<Record<string, never>>({
      dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
    }) as never;
  };
  const both = { ...access, columns: { name: 'read', vendor: 'read', carrier: 'read' } } as unknown as ResolvedAccess;
  const rows = [{ vendor: T1, carrier: T1 }];

  test('list path: each target table keeps its own title for the shared id', async () => {
    const targets = new Map<string, LinkTarget>([[TGT, { meta: target, access }], [TG2, { meta: targetB, access }]]);
    const out = await hydrateLinkTitles(txByTable(), two, rows, both, targets);
    expect(out.get(`${TGT}:${T1}`)).toBe('Alpha');
    expect(out.get(`${TG2}:${T1}`)).toBe('Beta');
  });

  test('detail path: the same', async () => {
    const catalog = { load: async (_tx: unknown, id: string) => (id === TG2 ? targetB : target) };
    const out = await hydrateLinkTitlesForRows(txByTable(), catalog as never, two, rows as never, async () => access);
    expect(out.get(`${TGT}:${T1}`)).toBe('Alpha');
    expect(out.get(`${TG2}:${T1}`)).toBe('Beta');
  });
});
