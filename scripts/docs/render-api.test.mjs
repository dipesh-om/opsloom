// Tests for apps/docs/scripts/render-api.mjs (DOCS-T4). Lives here so `npm run test:scripts` picks it up.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RENDER = path.join(ROOT, 'apps/docs/scripts/render-api.mjs');
const REAL = path.join(ROOT, 'docs/reference/api/openapi.json');
const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'render-api-'));
  made.push(d);
  return d;
};
const { renderApi } = await import(pathToFileURL(RENDER).href);

const err = (code, description = 'Error') => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } });
const fixture = () => ({
  openapi: '3.0.0',
  info: { title: 't', version: '1' },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    schemas: {
      ErrorEnvelope: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string', enum: ['not_found', 'forbidden', 'bad_request'] }, message: { type: 'string' } } },
      Thing: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: 'a | b <c> {d}' }, next: { $ref: '#/components/schemas/Thing' } } },
    },
  },
  paths: {
    '/v1/things': {
      get: { tags: ['things'], operationId: 'T.list', security: [{ bearer: [] }], responses: { 200: { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/Thing' } } } }, default: err() } },
      post: { tags: ['things'], operationId: 'T.create', 'x-wb-idempotent': 'transitions', security: [{ bearer: [] }], requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Thing' } } } }, responses: { 201: { description: 'Created' }, default: err() } },
    },
    '/v1/things/{id}': { delete: { tags: ['things'], security: [{ bearer: [] }], 'x-wb-error-codes': ['not_found'], responses: { 204: { description: 'No Content' }, default: err() } } },
    '/v1/health': { get: { tags: ['health'], security: [], responses: { 200: { description: 'OK' } } } },
  },
});
const render = (doc) => {
  const out = tmp();
  const files = renderApi(doc, out);
  return { out, files, text: Object.fromEntries(files.map((f) => [path.basename(f), fs.readFileSync(f, 'utf8')])) };
};

describe('[testing] renderApi', () => {
  it('operations group by tag', () => {
    const { files, text } = render(fixture());
    assert.deepEqual(files.map((f) => path.basename(f)), ['health.mdx', 'things.mdx']);
    assert.match(text['things.mdx'], /GET \/v1\/things`/);
    assert.match(text['things.mdx'], /POST \/v1\/things`/);
    assert.match(text['things.mdx'], /DELETE \/v1\/things\/\{id\}`/);
    assert.doesNotMatch(text['things.mdx'], /\/v1\/health/);
    assert.match(text['health.mdx'], /GET \/v1\/health`/);
    assert.equal((text['things.mdx'].match(/<Review /g) ?? []).length, 3);
    assert.match(text['things.mdx'], /<Review id=\{"api:POST \/v1\/things"\} hash="[0-9a-f]{12}" \/>/);
  });

  it('untagged operations group by the first path segment', () => {
    const doc = fixture();
    doc.paths['/v1/widgets'] = { get: { responses: { 200: { description: 'OK' } } } };
    assert.ok(render(doc).text['widgets.mdx']);
  });

  it('an @Internal route absent from openapi.json never appears', async () => {
    // The renderer cannot know which routes are @Internal(); reference.mjs drops them from the file. So: no @Internal() route
    // of the server sources (any method, normalised paths on both sides) is in the real file, and none is rendered.
    const { internalPaths, normalizePath } = await import(pathToFileURL(path.join(ROOT, 'scripts/docs-check.ts')).href);
    const listTs = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listTs(path.join(d, e.name)) : /\.ts$/.test(e.name) ? [path.join(d, e.name)] : []));
    const internal = new Set([...internalPaths(listTs(path.join(ROOT, 'apps/server/src')).map((file) => ({ file, text: fs.readFileSync(file, 'utf8') })))].map(normalizePath));
    const real = JSON.parse(fs.readFileSync(REAL, 'utf8'));
    const { text } = render(real);
    const rendered = Object.values(text).join('\n');
    const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
    for (const [p, item] of Object.entries(real.paths)) {
      assert.ok(!internal.has(normalizePath(p)), `${p} is @Internal but present in openapi.json`);
      for (const m of METHODS) if (item[m]) assert.ok(rendered.includes(`\`${m.toUpperCase()} ${p}\``), `${m} ${p} not rendered`);
    }
    const sections = [...rendered.matchAll(/^### `[A-Z]+ (\S+)`/gm)].map((m) => m[1]);
    for (const p of sections) assert.ok(!internal.has(normalizePath(p)), `${p} rendered but @Internal`);
  });

  it('error codes listed per operation', () => {
    const { text } = render(fixture());
    const sections = text['things.mdx'].split(/\n(?=### )/);
    const get = sections.find((s) => s.includes('GET /v1/things`'));
    const del = sections.find((s) => s.includes('DELETE /v1/things/{id}`'));
    for (const c of ['not_found', 'forbidden', 'bad_request']) assert.ok(get.includes(`\`${c}\``), c);
    assert.ok(del.includes('`not_found`'));
    assert.ok(!del.includes('`forbidden`'), 'x-wb-error-codes narrows the list');
    assert.ok(!text['health.mdx'].includes('Error codes'), 'no error response, no section');
  });

  it('renders security and x- extensions', () => {
    const { text } = render(fixture());
    assert.match(text['things.mdx'], /bearer/);
    assert.match(text['things.mdx'], /x-wb-idempotent/);
    assert.match(text['health.mdx'], /public/i);
  });

  it('escapes braces, angle brackets and pipes in schema text, and survives recursive schemas', () => {
    const { text } = render(fixture());
    assert.match(text['things.mdx'], /a \\\| b &lt;c&gt; \\\{d\\\}/);
  });

  it('is deterministic and the hash tracks content', () => {
    const a = render(fixture()).text;
    const b = render(fixture()).text;
    assert.deepEqual(a, b);
    const doc = fixture();
    doc.paths['/v1/things'].get.summary = 'changed';
    const c = render(doc).text['things.mdx'];
    const h = (t, key) => new RegExp(`id=\\{"api:${key.replace(/[{}]/g, '\\$&')}"\\} hash="([0-9a-f]+)"`).exec(t)[1];
    assert.notEqual(h(c, 'GET /v1/things'), h(a['things.mdx'], 'GET /v1/things'));
    assert.equal(h(c, 'POST /v1/things'), h(a['things.mdx'], 'POST /v1/things'));
  });

  it('the real openapi.json renders, offline, with no tenant terms', () => {
    const real = JSON.parse(fs.readFileSync(REAL, 'utf8'));
    const ops = Object.values(real.paths).reduce((n, p) => n + Object.keys(p).length, 0);
    const { files, text } = render(real);
    assert.ok(files.length > 1);
    const reviews = Object.values(text).reduce((n, t) => n + (t.match(/<Review /g) ?? []).length, 0);
    assert.equal(reviews, ops);
    for (const [n, t] of Object.entries(text)) assert.doesNotMatch(t, /https?:\/\//i, `${n} has a URL`);
    // the repo's docs checker (the customer-names rule) over apps/docs with the real pages in apps/docs/generated
    const gen = path.join(ROOT, 'apps/docs/generated/api-test-tmp');
    try {
      renderApi(real, gen);
      const r = spawnSync('node', [path.join(ROOT, 'scripts/docs/check.mjs'), '--only', 'customer-names'], { cwd: ROOT, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    } finally {
      fs.rmSync(path.join(ROOT, 'apps/docs/generated/api-test-tmp'), { recursive: true, force: true });
      try { fs.rmdirSync(path.join(ROOT, 'apps/docs/generated')); } catch { /* not empty or absent */ }
    }
  });

  it('a rendered page compiles as MDX', async (t) => {
    let compile;
    try {
      ({ compile } = await createRequire(path.join(ROOT, 'apps/docs/package.json')).resolve('@mdx-js/mdx') && (await import(pathToFileURL(createRequire(path.join(ROOT, 'apps/docs/package.json')).resolve('@mdx-js/mdx')).href)));
    } catch {
      return t.skip('@mdx-js/mdx is not installed');
    }
    const real = JSON.parse(fs.readFileSync(REAL, 'utf8'));
    for (const [name, body] of Object.entries(render(real).text)) await compile(body, { format: 'mdx' }).catch((e) => assert.fail(`${name}: ${e.message}`));
    for (const [name, body] of Object.entries(render(fixture()).text)) await compile(body, { format: 'mdx' }).catch((e) => assert.fail(`${name}: ${e.message}`));
  });

  it('descriptions cannot become ESM or block syntax', () => {
    const doc = fixture();
    doc.paths['/v1/things'].get.description = "import fs from 'node:fs'";
    doc.paths['/v1/things'].post.summary = 'export the report as CSV';
    doc.paths['/v1/things/{id}'].delete.description = '# heading\n::: note\nexport default 1\n- item';
    const t = render(doc).text['things.mdx'];
    assert.doesNotMatch(t, /^(import|export)\s/m);
    assert.doesNotMatch(t, /^(# heading|:::|- item)/m);
    assert.match(t, /&#105;mport fs from/);
  });

  it('markdown links, images and bare URLs from the spec are inert text', () => {
    const doc = fixture();
    doc.paths['/v1/things'].get.description = 'see ![x](https://evil.example/a.png) and [y](http://evil.example) and https://evil.example/z <https://a.example>';
    doc.components.schemas.Thing.properties.id.description = 'https://x.example/q ![i](//cdn.example/i.png)';
    doc.paths['/v1/things'].post.requestBody.content['application/json'].schema = { type: 'string', enum: ['http://enum.example'] };
    const t = render(doc).text['things.mdx'];
    assert.doesNotMatch(t, /https?:\/\//i);
    assert.doesNotMatch(t, /(?<!\\)!?\[[^\]]*(?<!\\)\]\(/);
    assert.match(t, /evil\.example/);
  });

  it('a double quote in a path stays inside the Review id', () => {
    const doc = fixture();
    doc.paths['/v1/we"ird'] = { get: { tags: ['things'], responses: { 200: { description: 'OK' } } } };
    const t = render(doc).text['things.mdx'];
    assert.match(t, /<Review id=\{"api:GET \/v1\/we\\"ird"\}/);
  });

  it('stale pages from a previous render are removed', () => {
    const out = tmp();
    const doc = fixture();
    doc.paths['/v1/secret'] = { get: { tags: ['secret'], responses: { 200: { description: 'OK' } } } };
    renderApi(doc, out);
    assert.ok(fs.existsSync(path.join(out, 'secret.mdx')));
    fs.writeFileSync(path.join(out, 'keep.txt'), 'x');
    delete doc.paths['/v1/secret'];
    renderApi(doc, out);
    assert.ok(!fs.existsSync(path.join(out, 'secret.mdx')));
    assert.ok(fs.existsSync(path.join(out, 'things.mdx')));
    assert.ok(fs.existsSync(path.join(out, 'keep.txt')), 'only .mdx files are cleared');
  });

  it('operation parameters override path-level ones of the same name and location', () => {
    const doc = fixture();
    doc.paths['/v1/things'].parameters = [{ in: 'query', name: 'limit', schema: { type: 'string' }, description: 'path level' }, { in: 'header', name: 'x-a', schema: { type: 'string' } }];
    doc.paths['/v1/things'].get.parameters = [{ in: 'query', name: 'limit', schema: { type: 'integer' }, description: 'op level' }];
    const sec = render(doc).text['things.mdx'].split(/\n(?=### )/).find((s) => s.includes('GET /v1/things`'));
    assert.match(sec, /op level/);
    assert.doesNotMatch(sec, /path level/);
    assert.match(sec, /x-a/);
  });

  it('renders trace operations', () => {
    const doc = fixture();
    doc.paths['/v1/things'].trace = { tags: ['things'], responses: { 200: { description: 'OK' } } };
    assert.match(render(doc).text['things.mdx'], /TRACE \/v1\/things`/);
  });

  it('renders request body and response schema tables', () => {
    const t = render(fixture()).text['things.mdx'];
    const post = t.split(/\n(?=### )/).find((s) => s.includes('POST /v1/things`'));
    assert.match(post, /#### Request body/);
    assert.match(post, /\| `id` \| string \| yes \|/);
    assert.match(post, /\| `next` \| Thing \|/);
    assert.doesNotMatch(post, /`next\.id`/, 'a recursive ref stops at its name');
    const get = t.split(/\n(?=### )/).find((s) => s.includes('GET /v1/things`'));
    assert.match(get, /##### `200` OK/);
    assert.match(get, /\| Field \| Type \| Required \| Description \|/);
  });

  it('labels guard and required-right extensions', () => {
    const doc = fixture();
    doc.paths['/v1/things'].get['x-wb-guards'] = ['WorkspaceGuard'];
    doc.paths['/v1/things'].get['x-wb-permissions'] = ['view_tables'];
    const t = render(doc).text['things.mdx'];
    assert.match(t, /Guards \(`x-wb-guards`\) \| `WorkspaceGuard`/);
    assert.match(t, /Required rights \(`x-wb-permissions`\) \| `view_tables`/);
  });

  it('the CLI writes apps/docs/generated/api from a given file', () => {
    const out = tmp();
    const r = spawnSync('node', [RENDER, '--openapi', REAL, '--out', out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.readdirSync(out).some((f) => f.endsWith('.mdx')));
    const bad = spawnSync('node', [RENDER, '--openapi', path.join(out, 'nope.json'), '--out', out], { encoding: 'utf8' });
    assert.equal(bad.status, 3);
  });

  it('the CLI exits 2 on bad usage and 3 when the out dir cannot be created', () => {
    const d = tmp();
    assert.equal(spawnSync('node', [RENDER, '--bogus'], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync('node', [RENDER, '--out'], { encoding: 'utf8' }).status, 2);
    fs.writeFileSync(path.join(d, 'file'), 'x');
    const r = spawnSync('node', [RENDER, '--openapi', REAL, '--out', path.join(d, 'file', 'sub')], { encoding: 'utf8' });
    assert.equal(r.status, 3, r.stderr);
  });
});
