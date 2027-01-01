import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const REFERENCE = path.join(HERE, 'reference.mjs');
const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const USAGE = `usage: wb <command> [options]

  wb init [dir]   write the starter files
  wb pull [--env dev]   fetch the workspace
`;
const files = {
  'packages/cli/bin/wb.mjs': (u = USAGE) => `process.stdout.write(${JSON.stringify(u)});\n`,
  'packages/cli/src/commands/init.ts': () => '',
  'packages/cli/src/commands/pull.ts': () => '',
  'packages/config-format/schemas/manifest.schema.json': () => JSON.stringify({ type: 'object', properties: { name: {}, formatVersion: {} }, required: ['name'] }),
  'packages/config-format/src/layout.ts': () => `export function pathFor(kind: string, ...keys: string[]): string {
  if (kind === 'manifest') return 'wb.yaml';
  if (kind === 'table') return \`tables/\${keys[0]}/table.yaml\`;
  throw new TypeError('unknown');
}\n`,
  'apps/server/src/config/env-schema.ts': (extra = '') => `import { z } from 'zod';
export const EnvSchema = z.object({ PORT: z.coerce.number().default(3003), API_SECRET: z.string().default('hunter2hunter2'), DATABASE_URL: z.url()${extra} }).transform((e) => e);\n`,
  'packages/types/src/permissions.ts': (extra = '') => `export const PERMISSION_KEYS = ['manage_tables', 'view_audit'${extra}] as const;\n`,
  'packages/types/src/platform.ts': () => `export const PLATFORM_PERMISSION_KEYS = ['view_platform'] as const;\n`,
  'apps/server/src/api/orders.controller.ts': () => `@Controller('v1/orders')
export class OrdersController {
  @Get()
  list() {}
  @Internal()
  @Post('purge')
  purge() {}
}\n`,
};

function fixture(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reference-'));
  made.push(dir);
  for (const [p, body] of Object.entries(files)) write(dir, p, body());
  for (const [p, body] of Object.entries(overrides)) write(dir, p, body);
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
}
function write(dir, p, body) {
  fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
  fs.writeFileSync(path.join(dir, p), body);
}
function ref(dir, ...args) {
  const r = spawnSync('node', [REFERENCE, '--root', dir, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const PARTS = ['--only', 'cli,schemas,env,permissions'];

describe('[testing] docs reference', () => {
  it('reference --check: a changed wb usage line, a new schema kind, a new env var and a new permission key are each reported', () => {
    const dir = fixture();
    assert.equal(ref(dir, ...PARTS).code, 0);
    assert.equal(ref(dir, '--check', ...PARTS).code, 0);

    write(dir, 'packages/cli/bin/wb.mjs', files['packages/cli/bin/wb.mjs'](USAGE.replace('fetch the workspace', 'download the workspace')));
    let r = ref(dir, '--check', ...PARTS);
    assert.equal(r.code, 1);
    assert.match(r.out, /docs\/reference\/cli\.md/);
    assert.equal(ref(dir, ...PARTS).code, 0);

    write(dir, 'packages/config-format/schemas/table.schema.json', JSON.stringify({ type: 'object', required: ['key'] }));
    r = ref(dir, '--check', ...PARTS);
    assert.equal(r.code, 1);
    assert.match(r.out, /docs\/reference\/file-formats\.md/);
    assert.equal(ref(dir, ...PARTS).code, 0);

    write(dir, 'apps/server/src/config/env-schema.ts', files['apps/server/src/config/env-schema.ts'](', LOG_LEVEL: z.string().default("info")'));
    r = ref(dir, '--check', ...PARTS);
    assert.equal(r.code, 1);
    assert.match(r.out, /docs\/reference\/environment-variables\.md/);
    assert.equal(ref(dir, ...PARTS).code, 0);

    write(dir, 'packages/types/src/permissions.ts', files['packages/types/src/permissions.ts'](", 'export_data'"));
    r = ref(dir, '--check', ...PARTS);
    assert.equal(r.code, 1);
    assert.match(r.out, /docs\/reference\/permissions\.md/);
  });

  it('a command in packages/cli/src/commands that the usage text lacks is an error; a secret default is not shown', () => {
    const dir = fixture({ 'packages/cli/src/commands/rollback.ts': '' });
    const r = ref(dir, '--only', 'cli');
    assert.equal(r.code, 1);
    assert.match(r.err, /rollback/);

    assert.equal(ref(dir, '--only', 'env').code, 0);
    const md = fs.readFileSync(path.join(dir, 'docs/reference/environment-variables.md'), 'utf8');
    assert.doesNotMatch(md, /hunter2/);
    assert.match(md, /\(secret, no default\)/);
    assert.match(md, /`PORT` \| number \| no \| `3003`/);
  });

  it('api: an @Internal route is left out', () => {
    const dir = fixture();
    const doc = {
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      paths: {
        '/v1/orders': { get: { tags: ['orders'], summary: 'List orders' } },
        '/v1/orders/purge': { post: { tags: ['orders'], summary: 'Purge orders' } },
      },
    };
    const file = path.join(dir, 'openapi-in.json');
    fs.writeFileSync(file, JSON.stringify(doc));
    const r = ref(dir, '--only', 'api', '--openapi', file);
    assert.equal(r.code, 0, r.err);
    const readme = fs.readFileSync(path.join(dir, 'docs/reference/api/README.md'), 'utf8');
    assert.match(readme, /\/v1\/orders`/);
    assert.match(readme, /List orders/);
    assert.doesNotMatch(readme, /purge/);
    const out = JSON.parse(fs.readFileSync(path.join(dir, 'docs/reference/api/openapi.json'), 'utf8'));
    assert.deepEqual(Object.keys(out.paths), ['/v1/orders']);
    assert.equal(ref(dir, '--check', '--only', 'api', '--openapi', file).code, 0);
  });

  it('api: --only api without a readable --openapi file exits 3', () => {
    const dir = fixture();
    assert.equal(ref(dir, '--only', 'api').code, 3);
    assert.equal(ref(dir, '--only', 'api', '--openapi', path.join(dir, 'missing.json')).code, 3);
    assert.equal(ref(dir, '--only', 'nope').code, 2);
  });

  it('output is byte-identical on a second run', () => {
    const dir = fixture();
    const read = () => PARTS_FILES.map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    const PARTS_FILES = ['cli.md', 'file-formats.md', 'environment-variables.md', 'permissions.md'].map((f) => `docs/reference/${f}`);
    assert.equal(ref(dir, ...PARTS).code, 0);
    const first = read();
    assert.equal(ref(dir, ...PARTS).code, 0);
    assert.deepEqual(read(), first);
  });
});
