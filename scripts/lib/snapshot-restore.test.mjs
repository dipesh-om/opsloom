import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { assertLocalTarget, createRolesSql, markerSql, notReadyMessage, pgRestoreArgs, planRestore, rewriteStackUrls, stackUrlRewriteSql, tierEnv, unrefreshedViewsMessage, verifyCounts, workspaceRolesIn } from './snapshot-restore.mjs';

const K = 'a'.repeat(64);
const OLD = 'b'.repeat(64);

describe('[platform] snapshot restore plan', () => {
  test('the wanted key is present: restore it', () => {
    assert.deepEqual(planRestore({ tier: 't2', wantKey: K, available: [OLD, K], locked: false }), { action: 'restore', key: K });
    assert.deepEqual(planRestore({ tier: 't2', wantKey: K, available: [K], locked: true }), { action: 'restore', key: K });
  });

  test('absent while the build lock is held: wait', () => {
    assert.deepEqual(planRestore({ tier: 't2', wantKey: K, available: [], locked: true }), { action: 'wait', key: K });
  });

  test('absent and unlocked: build', () => {
    assert.deepEqual(planRestore({ tier: 't2', wantKey: K, available: [], locked: false }), { action: 'build', key: K });
  });

  test('a stale key is never chosen, even when it is the only one available', () => {
    for (const locked of [true, false]) {
      const r = planRestore({ tier: 't1', wantKey: K, available: [OLD], locked });
      assert.equal(r.key, K);
      assert.notEqual(r.action, 'restore');
    }
  });

  test('available must be an array and locked a boolean', () => {
    assert.throws(() => planRestore({ tier: 't2', wantKey: K, available: undefined, locked: false }), /available/);
    assert.throws(() => planRestore({ tier: 't2', wantKey: K, available: [], locked: 'no' }), /locked/);
  });

  test('t0 has no snapshot and a bad tier or key is an error', () => {
    assert.deepEqual(planRestore({ tier: 't0', wantKey: null, available: [], locked: false }), { action: 'none', key: null });
    assert.throws(() => planRestore({ tier: 't9', wantKey: K, available: [], locked: false }), /tier/);
    assert.throws(() => planRestore({ tier: 't2', wantKey: 'xyz', available: [], locked: false }), /wantKey/);
  });
});

describe('[platform] snapshot restore row counts', () => {
  test('equal counts pass; a differing, missing or extra table is reported', () => {
    assert.deepEqual(verifyCounts({ 'public.a': 3, 'public.b': 0 }, { 'public.a': 3, 'public.b': 0 }), []);
    assert.deepEqual(verifyCounts({ 'public.a': 3 }, { 'public.a': 2 }), ['public.a: manifest 3, restored 2']);
    assert.deepEqual(verifyCounts({ 'public.a': 3 }, {}), ['public.a: manifest 3, restored missing']);
    assert.deepEqual(verifyCounts({}, { 'public.z': 1 }), ['public.z: manifest missing, restored 1']);
  });

  test('numbers and bigint strings compare equal; zero is not missing', () => {
    assert.deepEqual(verifyCounts({ 'public.a': 3, 'public.b': 0 }, { 'public.a': '3', 'public.b': '0' }), []);
    assert.deepEqual(verifyCounts({ 'public.b': 0 }, {}), ['public.b: manifest 0, restored missing']);
    assert.deepEqual(verifyCounts({}, {}), []);
  });

  test('NaN, negative, fractional and absent inputs are errors, not matches', () => {
    for (const bad of [NaN, -1, 1.5, 'x', null]) assert.throws(() => verifyCounts({ t: bad }, { t: bad }), /not a row count/);
    assert.throws(() => verifyCounts(null, {}), /manifest counts missing/);
    assert.throws(() => verifyCounts({}, undefined), /restored counts missing/);
  });
});

describe('[platform] snapshot restore pieces', () => {
  test('markerSql writes both marker tables and quotes its values', () => {
    const sql = markerSql('t1', K);
    assert.match(sql, /create table if not exists wb_stack\.snapshot \(tier text not null, key text not null, restored_at timestamptz not null default now\(\)\)/);
    assert.match(sql, /insert into wb_stack\.snapshot \(tier, key\) values \('t1', 'a{64}'\)/);
    assert.match(sql, /insert into wb_stack\.loaded/);
  });

  test('markerSql refuses t0, a bad tier and a bad key', () => {
    assert.throws(() => markerSql('t0', K), /tier/);
    assert.throws(() => markerSql("t1'; drop", K), /tier/);
    assert.throws(() => markerSql('t1', "x'--"), /key/);
  });

  test('pg_restore is parallel, cleans, restores from the filtered list, and targets the stack database as postgres', () => {
    assert.deepEqual(pgRestoreArgs(), ['pg_restore', '-j', '4', '--clean', '--if-exists', '--use-list', '/tmp/db.list', '-U', 'postgres', '-d', 'postgres', '/tmp/db.dump']);
    assert.deepEqual(pgRestoreArgs('/x/d.dump', '/x/d.list'), ['pg_restore', '-j', '4', '--clean', '--if-exists', '--use-list', '/x/d.list', '-U', 'postgres', '-d', 'postgres', '/x/d.dump']);
  });

  test('report views still empty after the refresh are named and stop the restore; none says nothing', () => {
    assert.equal(unrefreshedViewsMessage([]), null);
    const m = unrefreshedViewsMessage(['data_aa.r_one', 'data_bb.r_two']);
    assert.match(m, /^2 materialized view\(s\) the snapshot holds populated are still empty after the restore/);
    assert.match(m, /: data_aa\.r_one, data_bb\.r_two$/);
  });

  test('a missing snapshot says how to build it; a present one says nothing', () => {
    assert.match(notReadyMessage({ action: 'build', key: K }, 't1'), /heavy-run snapshot -- node scripts\/snapshot\.mjs build t1/);
    assert.equal(notReadyMessage({ action: 'restore', key: K }, 't1'), null);
    assert.equal(notReadyMessage({ action: 'wait', key: K }, 't1'), null);
  });

  test('tierEnv names the tier and key', () => {
    assert.deepEqual(tierEnv('t1', K), { WB_TIER: 't1', WB_SNAPSHOT_KEY: K });
  });

  test('restored counts that differ from the manifest are reported', () => {
    assert.deepEqual(verifyCounts({ 'public.a': 3, 'public.b': 0 }, { 'public.a': '3', 'public.b': '1' }), ['public.b: manifest 0, restored 1']);
  });
});

describe('[platform] snapshot restore workspace roles', () => {
  const R1 = `wb_ws_${'c'.repeat(32)}`;
  const R2 = `wb_ws_${'1'.repeat(32)}`;

  test('the roles a dump refers to are found once each, and look-alikes are not', () => {
    const sql = `GRANT USAGE ON SCHEMA data_core TO ${R1};\nALTER SCHEMA x OWNER TO ${R2};\nGRANT SELECT ON a TO ${R1};\n-- wb_ws_short, wb_ws_${'g'.repeat(32)}`;
    assert.deepEqual(workspaceRolesIn(sql), [R2, R1].sort());
    assert.deepEqual(workspaceRolesIn('nothing here'), []);
  });

  test('createRolesSql makes a NOLOGIN role only when missing, and refuses any other name', () => {
    const sql = createRolesSql([R1]);
    assert.match(sql, new RegExp(`create role ${R1} nologin nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls`));
    assert.match(sql, /if not exists/);
    assert.equal(createRolesSql([]), '');
    assert.throws(() => createRolesSql(['wb_app']), /not a workspace role/);
    assert.throws(() => createRolesSql([`${R1}; drop table x`]), /not a workspace role/);
  });
});

describe('[platform] snapshot restore target', () => {
  test('only a loopback database is accepted', () => {
    assertLocalTarget('postgresql://postgres:x@127.0.0.1:56722/postgres');
    assertLocalTarget('postgresql://postgres:x@localhost:5432/postgres');
    assert.throws(() => assertLocalTarget('postgresql://postgres:x@10.0.0.5:5432/postgres'), /non-local/);
    assert.throws(() => assertLocalTarget('postgresql://postgres:x@db.example.com/postgres'), /non-local/);
    assert.throws(() => assertLocalTarget('not a url'), /non-local/);
  });
});

// The rows below are the loopback URLs of a real T2 snapshot (built on base 566, read from its db.dump on 19 Nov 2026)
describe('[platform] a snapshot restored on another base points at its own stack', () => {
  const connector = 'http://127.0.0.1:56604';
  const inflow = JSON.stringify({ auth: 'none', baseUrl: 'http://127.0.0.1:56604' });

  test('built on 566, restored on 571: the mocks move to 57104', () => {
    assert.equal(rewriteStackUrls(connector, '571'), 'http://127.0.0.1:57104');
    assert.deepEqual(JSON.parse(rewriteStackUrls(inflow, '571')), { auth: 'none', baseUrl: 'http://127.0.0.1:57104' });
    assert.equal(rewriteStackUrls('http://localhost:56603/v1/hooks/x', '580'), 'http://localhost:58003/v1/hooks/x');
  });

  test('every URL in a value, and the same base is a no-op', () => {
    const two = 'a http://127.0.0.1:56604/x and http://127.0.0.1:56601/';
    assert.equal(rewriteStackUrls(two, '571'), 'a http://127.0.0.1:57104/x and http://127.0.0.1:57101/');
    assert.equal(rewriteStackUrls(inflow, '566'), inflow);
  });

  test('not a stack URL: other hosts, other port lengths and digits after the port stay', () => {
    for (const v of ['https://api.example.com:56604', 'http://10.0.0.1:56604', 'http://127.0.0.1:3004', 'http://127.0.0.1:566040', 'port 56604']) {
      assert.equal(rewriteStackUrls(v, '571'), v);
    }
  });

  test('the SQL rewrites the connector and inflow columns with the same pattern, triggers off', () => {
    const sql = stackUrlRewriteSql('571');
    const lines = sql.split(';\n');
    assert.equal(lines[0], 'set local session_replication_role = replica');
    assert.ok(lines.some((l) => l.startsWith('update public.connectors set base_url = regexp_replace(base_url, ')));
    assert.ok(lines.some((l) => l.startsWith('update public.inflow_connections set config = regexp_replace(config::text, ') && l.includes(')::jsonb where config::text ~ ')));
    for (const l of lines.slice(1)) assert.ok(l.includes("'\\1:571\\2\\3', 'g')"), l);
    // the pattern in the SQL is the one the JS mirror runs
    const pat = lines[1].match(/regexp_replace\([^,]+, '([^']+)'/)[1];
    assert.equal(connector.replace(new RegExp(pat, 'g'), '$1:571$2$3'), rewriteStackUrls(connector, '571'));
  });

  test('a base that is not 3 digits is refused', () => {
    for (const b of ['57', '5710', "57'; drop table x; --", undefined]) {
      assert.throws(() => stackUrlRewriteSql(b), /3 digits/);
      assert.throws(() => rewriteStackUrls('x', b), /3 digits/);
    }
  });
});
