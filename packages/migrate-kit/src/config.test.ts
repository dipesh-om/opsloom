import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { ConfigError, loadConfig } from './config.ts';

// All data here is fictional; the "secrets" are placeholders.

const WS = '0b1d2c3e-1111-4222-8333-444455556666';
const good = () => ({
  target: { url: 'https://staging.example.test', apiKeyEnv: 'MIG_KEY', workspaceId: WS, tables: { customers: '0b1d2c3e-1111-4222-8333-444455557777' } },
  sources: { legacy: { kind: 'postgres', urlEnv: 'MIG_LEGACY_URL' } },
  control: { urlEnv: 'MIG_CONTROL_URL' },
  steps: './steps.ts',
  concurrency: 2,
});
const env = { MIG_KEY: 'placeholder-key-value', MIG_LEGACY_URL: 'postgres://placeholder-legacy', MIG_CONTROL_URL: 'postgres://placeholder-control' };

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'migkit-cfg-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const write = (body: unknown, name = 'migrate.json'): string => {
  const p = join(dir, name);
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
  return p;
};
const edit = (f: (c: Record<string, any>) => void): string => {
  const c = good() as Record<string, any>;
  f(c);
  return write(c);
};

describe('[platform] migrate-kit config', () => {
  test('loads_json_and_yaml_and_resolves_secrets_from_the_named_env_vars', () => {
    const c = loadConfig(write(good()), env);
    assert.equal(c.target.url, 'https://staging.example.test');
    assert.equal(c.target.workspaceId, WS);
    assert.equal(c.concurrency, 2);
    assert.equal(c.stepsPath, join(dir, 'steps.ts')); // relative to the config file
    assert.equal(c.secrets.apiKey, 'placeholder-key-value');
    assert.equal(c.secrets.controlUrl, 'postgres://placeholder-control');
    assert.deepEqual(c.secrets.sourceUrls, { legacy: 'postgres://placeholder-legacy' });
    const y = loadConfig(write('target:\n  url: https://staging.example.test\n  apiKeyEnv: MIG_KEY\n  workspaceId: ' + WS + '\nsources:\n  legacy: {kind: mysql, urlEnv: MIG_LEGACY_URL}\ncontrol: {urlEnv: MIG_CONTROL_URL}\nsteps: ./steps.ts\nconcurrency: 1\n', 'migrate.yaml'), env);
    assert.equal(y.sources.legacy!.kind, 'mysql');
  });

  test('a_control_only_load_needs_only_the_control_variable', () => {
    const c = loadConfig(write(good()), { MIG_CONTROL_URL: 'postgres://placeholder-control' }, { secrets: 'control' });
    assert.equal(c.secrets.controlUrl, 'postgres://placeholder-control');
    assert.equal(c.secrets.apiKey, undefined);
    assert.deepEqual(c.secrets.sourceUrls, {});
    assert.throws(() => loadConfig(write(good()), { MIG_CONTROL_URL: 'postgres://placeholder-control', MIG_LEGACY_URL: 'postgres://placeholder-legacy' }), /MIG_KEY/); // the default needs them all
    assert.throws(() => loadConfig(write(good()), {}, { secrets: 'control' }), /MIG_CONTROL_URL/);
    const t = loadConfig(write(good()), { MIG_CONTROL_URL: 'postgres://placeholder-control', MIG_KEY: 'placeholder-key-value' }, { secrets: 'target' }); // `init`: no source urls
    assert.equal(t.secrets.apiKey, 'placeholder-key-value');
    assert.deepEqual(t.secrets.sourceUrls, {});
    assert.throws(() => loadConfig(write(good()), { MIG_CONTROL_URL: 'postgres://placeholder-control' }, { secrets: 'target' }), /MIG_KEY/);
    assert.throws(() => loadConfig(write(good()), env, { secrets: 'some' as never }), ConfigError);
  });

  test('secrets_never_leave_through_serialising_or_error_text', () => {
    const c = loadConfig(write(good()), env);
    const shown = JSON.stringify(c) + String(Object.keys(c)) + JSON.stringify(Object.entries(c));
    for (const v of Object.values(env)) assert.ok(!shown.includes(v), 'a secret value is in the serialised config');
    assert.ok(shown.includes('MIG_KEY')); // the name of the variable is fine
    // a missing variable is named, never a value; a value that looks like a url does not reach the message either
    assert.throws(() => loadConfig(write(good()), { ...env, MIG_KEY: undefined }), (e: Error) => e instanceof ConfigError && /MIG_KEY/.test(e.message));
    assert.throws(() => loadConfig(write(good()), { ...env, MIG_KEY: '' }), /MIG_KEY/);
    const bad = edit((x) => (x.target.url = 'https://user:p4ssw0rd@staging.example.test'));
    assert.throws(() => loadConfig(bad, env), (e: Error) => e instanceof ConfigError && !e.message.includes('p4ssw0rd'));
  });

  test('a_secret_written_into_the_file_is_refused', () => {
    assert.throws(() => loadConfig(edit((c) => (c.target.apiKey = 'placeholder')), env), ConfigError); // unknown key: only apiKeyEnv exists
    assert.throws(() => loadConfig(edit((c) => (c.sources.legacy.url = 'postgres://x')), env), ConfigError);
    assert.throws(() => loadConfig(edit((c) => (c.target.apiKeyEnv = 'placeholder-key-value')), env), /apiKeyEnv/); // not an env var name
    assert.throws(() => loadConfig(edit((c) => (c.sources.legacy.urlEnv = 'lower_case')), env), /urlEnv/);
  });

  test('every_field_is_checked', () => {
    const cases: [string, (c: Record<string, any>) => void, RegExp][] = [
      ['workspace', (c) => (c.target.workspaceId = 'not-a-uuid'), /workspaceId/],
      ['url', (c) => (c.target.url = 7), /url/],
      ['kind', (c) => (c.sources.legacy.kind = 'oracle'), /kind/],
      ['no sources', (c) => (c.sources = {}), /sources/],
      ['source name', (c) => (c.sources = { 'Bad Name': { kind: 'postgres', urlEnv: 'MIG_LEGACY_URL' } }), /source name/],
      ['control', (c) => delete c.control, /control/],
      ['steps', (c) => (c.steps = ''), /steps/],
      ['concurrency 0', (c) => (c.concurrency = 0), /concurrency/],
      ['concurrency 1.5', (c) => (c.concurrency = 1.5), /concurrency/],
      ['concurrency text', (c) => (c.concurrency = '2'), /concurrency/],
      ['concurrency 17', (c) => (c.concurrency = 17), /concurrency/],
      ['tables not uuid', (c) => (c.target.tables = { customers: 'x' }), /tables/],
      ['tables name', (c) => (c.target.tables = { 'Bad Name': WS }), /tables/],
      ['unknown top key', (c) => (c.extra = 1), /extra/],
      ['unknown target key', (c) => (c.target.extra = 1), /extra/],
    ];
    for (const [name, f, re] of cases) assert.throws(() => loadConfig(edit(f), env), (e: Error) => e instanceof ConfigError && re.test(e.message), name);
    assert.throws(() => loadConfig(write('{not json'), env), ConfigError);
    assert.throws(() => loadConfig(write('[]'), env), ConfigError);
    assert.throws(() => loadConfig(join(dir, 'missing.json'), env), ConfigError);
    assert.throws(() => loadConfig(write('x'.repeat(70_000)), env), /too large/);
    const o = loadConfig(edit((c) => (c.overrides = './fixes.csv')), env);
    assert.equal(o.overridesPath, join(dir, 'fixes.csv'));
  });
});
