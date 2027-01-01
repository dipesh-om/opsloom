import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { candidates, tokensOf, searchFiles, supabaseLeftovers, definedObjects, defaultInitFile } from './lib/db/dead-objects.mjs';

const e = (name, type, schema, body) => `--\n-- Name: ${name}; Type: ${type}; Schema: ${schema}; Owner: -\n--\n\n${body}\n\n`;
const fn = (n, body = 'select 1') => e(`${n}()`, 'FUNCTION', 'private', `CREATE FUNCTION private.${n}() RETURNS void LANGUAGE sql AS $$ ${body} $$;`);

describe('[platform] dead-object candidates', () => {
  test('a name used only in seed SQL or a string literal is a reader (Review Focus #4)', () => {
    const init = fn('wb_expire_trace_payloads') + fn('seeded') + fn('orphan');
    const repoTokens = tokensOf("{ call: 'select private.wb_expire_trace_payloads()' }\nselect private.seeded();");
    assert.deepEqual(candidates({ initSql: init, repoTokens }).map((o) => o.name), ['orphan']);
  });

  test('callers inside the init file count; a table\'s own index, policy and grant do not', () => {
    const init = fn('helper') + fn('caller', 'select private.helper()')
      + e('t', 'TABLE', 'public', 'CREATE TABLE public.t (id int);') + e('t t_i', 'INDEX', 'public', 'CREATE INDEX t_i ON public.t (id);')
      + e('t p', 'POLICY', 'public', 'CREATE POLICY p ON public.t USING (true);') + e('TABLE t', 'ACL', 'public', 'GRANT SELECT ON TABLE public.t TO wb_app;');
    assert.deepEqual(candidates({ initSql: init, repoTokens: tokensOf('caller') }).map((o) => o.name), ['t']);
  });

  test('the generated Kysely schema is not evidence of a reader (Review Focus #4)', () => {
    assert.deepEqual(searchFiles(['apps/server/src/db/schema.generated.ts', 'apps/server/src/a.ts', 'docs/README.md']), ['apps/server/src/a.ts']);
  });

  test('searchFiles keeps only the search paths, including db/tests and the two seed files', () => {
    const tracked = ['packages/x/y.ts', 'scripts/a.mjs', 'db/tests/t.sql', 'db/seed.sql', 'db/seed.dev.sql', 'db/migrations/0001_init.sql', 'db/seed.other.sql', 'appsx/a.ts'];
    assert.deepEqual(searchFiles(tracked), ['packages/x/y.ts', 'scripts/a.mjs', 'db/tests/t.sql', 'db/seed.sql', 'db/seed.dev.sql']);
  });

  test('a name used by another SQL object counts, but only the object itself does not', () => {
    const init = e('base', 'TABLE', 'public', 'CREATE TABLE public.base (id int);')
      + e('child', 'TABLE', 'public', 'CREATE TABLE public.child (b int REFERENCES public.base (id));')
      + e('v', 'VIEW', 'public', 'CREATE VIEW public.v AS SELECT 1;')
      + fn('selfcall', 'select private.selfcall()');
    assert.deepEqual(candidates({ initSql: init, repoTokens: new Set() }).map((o) => o.name).sort(), ['child', 'selfcall', 'v']);
  });

  test('a repo token of the bare name is a reader, and each candidate carries kind, schema and line', () => {
    const init = fn('a') + fn('b');
    const [only] = candidates({ initSql: init, repoTokens: tokensOf('call a') });
    assert.deepEqual(only, { kind: 'FUNCTION', schema: 'private', name: 'b', line: 8 });
  });

  test('definedObjects lists definers only, with argument lists stripped', () => {
    const init = e('f(uuid, text)', 'FUNCTION', 'public', 'CREATE FUNCTION public.f(uuid, text) RETURNS void AS $$ $$;') + e('t i', 'INDEX', 'public', 'CREATE INDEX i ON public.t (x);') + e('s', 'SEQUENCE', 'public', 'CREATE SEQUENCE public.s;');
    assert.deepEqual(definedObjects(init).map((o) => `${o.kind} ${o.schema}.${o.name}`), ['FUNCTION public.f', 'SEQUENCE public.s']);
  });

  test('tokensOf splits identifiers out of code and string literals', () => {
    assert.deepEqual([...tokensOf("select private.f1(); 'x_y'")].sort(), ['f1', 'private', 'select', 'x_y']);
  });
});

describe('[platform] supabase leftovers', () => {
  test('grants and policies to anon, authenticated or service_role', () => {
    assert.deepEqual(supabaseLeftovers('GRANT SELECT ON TABLE public.t TO anon;\nGRANT SELECT ON TABLE public.t TO wb_app;').map((l) => l.line), [1]);
    const sql = [
      'CREATE POLICY p1 ON public.t FOR SELECT TO authenticated USING (true);',
      'CREATE POLICY p2 ON public.t FOR ALL TO service_role USING (true);',
      'CREATE POLICY p3 ON public.t FOR ALL TO wb_app USING (true);',
      '-- GRANT ALL ON public.t TO anon;',
      'GRANT ALL ON SCHEMA public TO wb_app, service_role;',
    ].join('\n');
    assert.deepEqual(supabaseLeftovers(sql).map((l) => l.line), [1, 2, 5]);
  });
});

describe('[platform] default init file', () => {
  test('the explicit file wins, then 0001_init.sql, then 0001_baseline.sql', () => {
    assert.equal(defaultInitFile({ explicit: 'x.sql', exists: () => true }), 'x.sql');
    assert.equal(defaultInitFile({ exists: () => true }), 'db/migrations/0001_init.sql');
    assert.equal(defaultInitFile({ exists: (f) => f.endsWith('0001_baseline.sql') }), 'db/migrations/0001_baseline.sql');
    assert.throws(() => defaultInitFile({ exists: () => false }), /no init file/);
  });
});
