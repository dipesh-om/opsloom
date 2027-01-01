import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadFixture, withInflowSecretRef } from './__fixtures__/load.ts';
import type { PackageModel } from './model.ts';
import { parsePackage } from './parse.ts';
import { resolvePlaceholders as resolve } from './placeholders.ts';

const model = (): PackageModel => structuredClone(parsePackage(loadFixture()).model);
// the fixture carries placeholders of its own: give them values so a test sees only what it adds
const FIXTURE_VALUES: Record<string, string> = Object.fromEntries(resolve(model(), {}).unresolved.map((n) => [n, 'https://fixture.example.test']));
const resolvePlaceholders = (m: PackageModel, values: Record<string, string>) => resolve(m, { ...FIXTURE_VALUES, ...values });
const connector = (m: PackageModel) => Object.values(m.connectors)[0]!;

describe('[platform] resolvePlaceholders', () => {
  it('resolvePlaceholders replaces ${LSQ_BASE_URL} and reports unresolved names', () => {
    const m = model();
    const c = connector(m).connector;
    c.baseUrl = '${LSQ_BASE_URL}/v2';
    c.description = 'region ${REGION} on ${MISSING_ONE} and ${MISSING_ONE} and ${MISSING_TWO}';
    const r = resolvePlaceholders(m, { LSQ_BASE_URL: 'https://crm.example.test', REGION: 'qa' });
    assert.equal(connector(r.model).connector.baseUrl, 'https://crm.example.test/v2');
    assert.equal(connector(r.model).connector.description, 'region qa on ${MISSING_ONE} and ${MISSING_ONE} and ${MISSING_TWO}');
    assert.deepEqual(r.unresolved, ['MISSING_ONE', 'MISSING_TWO']);
    assert.deepEqual(r.blocked, []);
  });

  it('does not mutate its input and shares nothing mutable with the result', () => {
    const m = model();
    connector(m).connector.baseUrl = '${A}';
    const before = JSON.stringify(m);
    const r = resolvePlaceholders(m, { A: 'https://a.example.test' });
    assert.equal(JSON.stringify(m), before);
    assert.notEqual(r.model, m);
    connector(r.model).connector.name = 'changed';
    assert.equal(JSON.stringify(m), before);
  });

  it('resolves inside nested objects and arrays, in several places of one string, and leaves non-strings alone', () => {
    const m = model();
    const x = m as unknown as { settings: Record<string, unknown> };
    x.settings.probe = { a: ['${P}-${Q}', 7, true, null, { b: 'x${P}' }] };
    const r = resolvePlaceholders(m, { P: 'one', Q: 'two' });
    assert.deepEqual((r.model as unknown as typeof x).settings.probe, { a: ['one-two', 7, true, null, { b: 'xone' }] });
  });

  it('a value is inserted once: a value that looks like a placeholder is not expanded again', () => {
    const m = model();
    connector(m).connector.baseUrl = '${A}';
    const r = resolvePlaceholders(m, { A: '${B}', B: 'deep' });
    assert.equal(connector(r.model).connector.baseUrl, '${B}');
  });

  it('does not resolve in credential-ish fields: it leaves them and reports them as blocked', () => {
    const m = model();
    const c = connector(m).connector as unknown as Record<string, unknown>;
    c.defaultHeaders = { 'x-token': 'Bearer ${LSQ_TOKEN}' };
    c.authConfig = { password: '${DB_PASS}', nested: { apiKey: '${K}' } };
    c.baseUrl = '${LSQ_BASE_URL}';
    const r = resolvePlaceholders(m, { LSQ_BASE_URL: 'https://crm.example.test', LSQ_TOKEN: 'fake-1', DB_PASS: 'fake-2', K: 'fake-3' });
    const out = connector(r.model).connector as unknown as Record<string, unknown>;
    assert.equal(out.baseUrl, 'https://crm.example.test');
    assert.deepEqual(out.defaultHeaders, { 'x-token': 'Bearer ${LSQ_TOKEN}' });
    assert.deepEqual(out.authConfig, { password: '${DB_PASS}', nested: { apiKey: '${K}' } });
    assert.deepEqual(r.blocked.map((b) => b.name).sort(), ['DB_PASS', 'K', 'LSQ_TOKEN']);
    assert.deepEqual(r.unresolved, []);
    assert.ok(r.blocked.every((b) => typeof b.path === 'string' && b.path.length > 0));
    assert.ok(!JSON.stringify(r).includes('fake-'), 'no value leaks into the report');
  });

  it('the credential field names are matched whatever their case and style', () => {
    const m = model();
    const c = connector(m).connector as unknown as Record<string, unknown>;
    c.extra = { API_KEY: '${A}', 'api-key': '${B}', Authorization: '${C}', secret: '${D}', token: '${E}', Headers: '${F}' };
    const r = resolvePlaceholders(m, { A: 'v', B: 'v', C: 'v', D: 'v', E: 'v', F: 'v' });
    assert.deepEqual(r.blocked.map((b) => b.name).sort(), ['A', 'B', 'C', 'D', 'E', 'F']);
  });

  it('a name that is not valid, a lone ${ or a missing } is left as written and not reported', () => {
    const m = model();
    connector(m).connector.description = 'a ${lower} b ${ c ${UNTERMINATED d $ {X} ${} ${' + 'A'.repeat(70) + '}';
    const before = connector(m).connector.description;
    const r = resolvePlaceholders(m, { lower: 'no', X: 'no', A: 'no' });
    assert.equal(connector(r.model).connector.description, before);
    assert.deepEqual(r.unresolved, []);
  });

  it('a name that is only on the Object prototype is unresolved, not found', () => {
    const m = model();
    connector(m).connector.description = '${CONSTRUCTOR} ${TOSTRING}';
    const r = resolvePlaceholders(m, {});
    assert.equal(connector(r.model).connector.description, '${CONSTRUCTOR} ${TOSTRING}');
    assert.deepEqual(r.unresolved, ['CONSTRUCTOR', 'TOSTRING']);
  });

  it('function source, code-rule bodies and the environment files are not touched', () => {
    const m = model();
    const fn = Object.values(m.functions)[0]!;
    fn.code = 'return `${A}`;';
    const env = Object.values(m.environments)[0]!;
    const envBefore = JSON.stringify(env);
    const r = resolvePlaceholders(m, { A: 'x' });
    assert.equal(Object.values(r.model.functions)[0]!.code, 'return `${A}`;');
    assert.equal(JSON.stringify(Object.values(r.model.environments)[0]), envBefore);
    assert.deepEqual(r.unresolved, []);
  });

  it('a {secret: NAME} reference is left as it is and never resolved', () => {
    const m = model();
    const c = connector(m).connector as unknown as Record<string, unknown>;
    c.secret = { secret: 'LSQ_KEY' };
    const r = resolvePlaceholders(m, { LSQ_KEY: 'fake-value' });
    assert.deepEqual((connector(r.model).connector as unknown as Record<string, unknown>).secret, { secret: 'LSQ_KEY' });
    assert.ok(!JSON.stringify(r.model).includes('fake-value'));
  });

  it('an inflow connection\'s {secret: NAME} reference is left as it is and never resolved', () => {
    const m = withInflowSecretRef(model());
    const r = resolvePlaceholders(m, { CRM_KEY: 'fake-value' });
    assert.deepEqual(r.model.inflows.crm_leads!.connection.secret, { secret: 'CRM_KEY' });
    assert.ok(!JSON.stringify(r.model).includes('fake-value'));
  });

  // Absolute budgets flake on a loaded runner, so these compare the time at n with the time at 4n: linear growth gives a
  // ratio near 4, a quadratic loop near 16. The two sizes are timed in turns and each keeps its fastest run: a stall only
  // ever adds time, so the minimum drops it (a best of 3 in a row let one stall hit every run of one size), while a
  // quadratic loop is slower on every run and still shows.
  const assertLinear = (build: (n: number) => () => void): void => {
    const runs = [build(1), build(4)];
    const best = [Infinity, Infinity];
    for (let i = 0; i < 6; i++) {
      runs.forEach((run, k) => {
        const t0 = process.hrtime.bigint();
        run();
        best[k] = Math.min(best[k]!, Number(process.hrtime.bigint() - t0) / 1e6);
      });
    }
    const small = Math.max(best[0]!, 1); // 1 ms floor: a timer-resolution blip must not make the ratio huge
    const large = best[1]!;
    assert.ok(large < small * 10, `grows faster than linear: n took ${small.toFixed(1)} ms, 4n took ${large.toFixed(1)} ms (fastest of 6)`);
  };

  it('runs in linear time on a string made of many "://" and on a long run of credential-named query parameters', () => {
    const build = (k: number) => () => {
      const m = model();
      connector(m).connector.description = '${A}' + '://'.repeat(75_000 * k);
      connector(m).connector.baseUrl = 'https://h.example.test/?' + 'token=${A}&'.repeat(12_500 * k);
      const r = resolvePlaceholders(m, { A: 'x' });
      assert.equal(connector(r.model).connector.description, 'x' + '://'.repeat(75_000 * k));
      assert.equal(r.blocked.length, 12_500 * k);
    };
    assertLinear(build);
  });

  it('runs in linear time on a 100k character string', () => {
    const build = (k: number) => () => {
      const m = model();
      const hostile = '${'.repeat(12_500 * k) + 'A'.repeat(12_500 * k);
      const many = '${A}'.repeat(6_250 * k);
      connector(m).connector.description = hostile;
      connector(m).connector.baseUrl = many;
      const r = resolvePlaceholders(m, { A: 'x' });
      assert.equal(connector(r.model).connector.baseUrl, 'x'.repeat(6_250 * k));
      assert.equal(connector(r.model).connector.description, hostile);
    };
    assertLinear(build);
  });

  const inflow = (m: PackageModel) => Object.values(m.inflows)[0]!;
  const operation = (m: PackageModel) => Object.values(connector0(m).operations)[0]!;
  const connector0 = (m: PackageModel) => Object.values(m.connectors)[0]!;
  const blockedNames = (r: { blocked: { name: string }[] }) => r.blocked.map((b) => b.name).sort();
  const ALL = { A: 'v1', B: 'v2', C: 'v3', D: 'v4', E: 'v5', F: 'v6', G: 'v7', H: 'v8', TOK: 'v9', USR: 'v10', PW: 'v11' };

  it('blocks the whole credential family that lint recognises, in a connector: clientSecret, accessToken, auth_token, bearerToken, privateKey, credentials, extraHeaders', () => {
    const m = model();
    const c = connector0(m).connector as unknown as Record<string, unknown>;
    c.extra = { clientSecret: '${A}', accessToken: '${B}', auth_token: '${C}', bearerToken: '${D}', privateKey: '${E}', credentials: '${F}', extraHeaders: { x: '${G}' }, dbPassword: '${H}', clientId: '${TOK}' };
    const r = resolvePlaceholders(m, ALL);
    assert.deepEqual(blockedNames(r), ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
    const out = (connector0(r.model).connector as unknown as { extra: Record<string, unknown> }).extra;
    assert.equal(out.clientSecret, '${A}');
    assert.deepEqual(out.extraHeaders, { x: '${G}' });
    assert.equal(out.clientId, 'v9', 'clientId is not a credential name outside authConfig');
  });

  it('blocks an inflow connection\'s whole config, and an operation\'s query and body credentials', () => {
    const m = model();
    (inflow(m).connection.config as Record<string, unknown>).anything = '${A}';
    const op = operation(m) as unknown as Record<string, unknown>;
    op.query = { api_key: '${B}', page: '${C}' };
    op.body = { appKey: '${D}', note: '${E}', nested: { clientSecret: '${F}' } };
    const r = resolvePlaceholders(m, ALL);
    assert.deepEqual(blockedNames(r), ['A', 'B', 'D', 'F']);
    const o = operation(r.model) as unknown as { query: Record<string, string>; body: Record<string, unknown> };
    assert.equal(o.query.api_key, '${B}');
    assert.equal(o.query.page, 'v3');
    assert.equal(o.body.note, 'v5');
    assert.equal((inflow(r.model).connection.config as Record<string, unknown>).anything, '${A}');
  });

  it('blocks a placeholder in a credential slot of a url (userinfo, credential query parameter) and resolves the rest of the url', () => {
    const m = model();
    const c = connector0(m).connector;
    c.baseUrl = 'https://${USR}:${PW}@${A}/v1?page=${B}&api_key=${TOK}&sig=${C}';
    const r = resolvePlaceholders(m, ALL);
    assert.deepEqual(blockedNames(r), ['PW', 'TOK', 'USR']);
    assert.equal(connector0(r.model).connector.baseUrl, 'https://${USR}:${PW}@v1/v1?page=v2&api_key=${TOK}&sig=v3');
    const m2 = model();
    connector0(m2).connector.description = 'see https://h.example.test/x?token=${TOK}';
    assert.deepEqual(blockedNames(resolvePlaceholders(m2, ALL)), ['TOK']);
  });

  it('a placeholder under a header list entry named like a credential is blocked', () => {
    const m = model();
    (m as unknown as { settings: Record<string, unknown> }).settings.hdrs = [{ name: 'X-Api-Key', value: '${A}' }, { name: 'X-Region', value: '${B}' }];
    const r = resolvePlaceholders(m, ALL);
    assert.deepEqual(blockedNames(r), ['A']);
  });

  it('function source and code-rule bodies contribute nothing to unresolved or blocked, with no values supplied', () => {
    const m = model();
    Object.values(m.functions)[0]!.code = 'return `${MAX_TRIES}` + `${A}`;';
    const rb = Object.values(m.rules)[0]!;
    rb.rule = { ...rb.rule, kind: 'code', body: { language: 'js', source: 'return `${MAX_TRIES}`;' } } as unknown as typeof rb.rule;
    const r = resolve(m, {});
    assert.ok(!r.unresolved.includes('MAX_TRIES') && !r.unresolved.includes('A'));
    assert.ok(r.blocked.every((b) => !b.path.startsWith('functions.') || !b.path.endsWith('.code')));
    assert.equal(Object.values(r.model.functions)[0]!.code, 'return `${MAX_TRIES}` + `${A}`;');
    assert.deepEqual((Object.values(r.model.rules)[0]!.rule as unknown as { body: unknown }).body, { language: 'js', source: 'return `${MAX_TRIES}`;' });
  });

  it('an own __proto__ key is carried as data and never changes a prototype; a model nested too deeply is refused', () => {
    const m = model();
    (m as unknown as { settings: Record<string, unknown> }).settings.probe = JSON.parse('{"__proto__": {"polluted": "${A}"}, "ok": "${A}"}');
    const r = resolvePlaceholders(m, { A: 'x' });
    const probe = (r.model as unknown as { settings: { probe: Record<string, unknown> } }).settings.probe;
    assert.equal(probe.ok, 'x');
    assert.equal(Object.getPrototypeOf(probe), Object.prototype);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.deepEqual(Object.getOwnPropertyDescriptor(probe, '__proto__')?.value, { polluted: 'x' });
    const deep = model();
    let n: Record<string, unknown> = {};
    (deep as unknown as { settings: Record<string, unknown> }).settings.deep = n;
    for (let i = 0; i < 5000; i++) n = (n.next = {}) as Record<string, unknown>;
    assert.throws(() => resolvePlaceholders(deep, {}), /too deep/);
  });
});
