import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely';
import { bindActor, compileScope } from '../../modules/access/scope';
import { actorFixture, tableMetaFixture } from '../../modules/access/scope/fixtures';
import { predicateSql } from './predicate';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = new Kysely<any>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

describe('[access] predicateSql', () => {
  const meta = tableMetaFixture({ region: 'single_select', amount: 'number' });
  const region = meta.columnsByKey.get('region')!.physicalName;
  const amount = meta.columnsByKey.get('amount')!.physicalName;
  const from = sql`${sql.table(`${meta.schema}.${meta.physicalName}`)}`.as('r');

  test('renumbers local placeholders after the query parameters and binds values as parameters', () => {
    const p1 = { sql: `"r"."${region}" = $1::text or "r"."${amount}" > $2::numeric`, params: ['south', 10] };
    const p2 = bindActor(compileScope({ '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] }, meta), actorFixture({ userId: 'u9' }));
    const q = db
      .selectFrom(from)
      .select(sql<string>`"r"."id"`.as('id'))
      .where(sql<boolean>`"r"."row_no" > ${7}`)
      .where(predicateSql(p1))
      .where(predicateSql(p2))
      .compile();
    expect(q.sql).toBe(
      `select "r"."id" as "id" from "${meta.schema}"."${meta.physicalName}" as "r" where "r"."row_no" > $1` +
        ` and ("r"."${region}" = $2::text or "r"."${amount}" > $3::numeric) and ("r"."created_by" = $4)`,
    );
    expect(q.parameters).toEqual([7, 'south', 10, 'u9']);
  });

  test('a placeholder used twice and $10+ are renumbered correctly', () => {
    const params = Array.from({ length: 10 }, (_, i) => i + 1);
    const p = { sql: `$10 = $1 and $1 = $2 and $3 in ($4, $5, $6, $7, $8, $9)`, params };
    const q = db.selectFrom(from).selectAll().where(sql<boolean>`true`).where(predicateSql(p)).compile();
    expect(q.sql).toContain('($1 = $2 and $3 = $4 and $5 in ($6, $7, $8, $9, $10, $11))');
    expect(q.parameters).toEqual([10, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test('never inlines values', () => {
    const q = db.selectFrom(from).selectAll().where(predicateSql({ sql: '"r"."x" = $1', params: ["'; drop table t; --"] })).compile();
    expect(q.sql).not.toContain('drop');
  });

  test('refuses unbound actor markers and out-of-range placeholders', () => {
    const unbound = compileScope({ '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] }, meta);
    expect(() => predicateSql(unbound)).toThrow(/bindActor/);
    expect(() => predicateSql({ sql: '$2', params: [1] })).toThrow(/\$2/);
    expect(() => predicateSql({ sql: '$0', params: [1] })).toThrow(/\$0/);
  });

  test('refuses a plain-object parameter, including one that lost its ActorParam brand over JSON', () => {
    // JSON.parse(JSON.stringify(actorParam)) drops the class and its brand getter, leaving a plain {path} object.
    const bound = bindActor(compileScope({ '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] }, meta), actorFixture({ userId: 'u9' }));
    const roundTripped = JSON.parse(JSON.stringify({ sql: bound.sql, params: [{ path: 'id' }] }));
    expect(() => predicateSql(roundTripped)).toThrow(/plain object/);
    expect(() => predicateSql({ sql: '$1', params: [{}] })).toThrow(/plain object/);
    // arrays, Dates, Buffers, null and scalars are legitimate parameter shapes and stay unaffected.
    expect(() => predicateSql({ sql: '$1', params: [['a', 'b']] })).not.toThrow();
    expect(() => predicateSql({ sql: '$1', params: [new Date()] })).not.toThrow();
    expect(() => predicateSql({ sql: '$1', params: [Buffer.from('x')] })).not.toThrow();
    expect(() => predicateSql({ sql: '$1', params: [null] })).not.toThrow();
  });
});
