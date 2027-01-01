import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FEATURE_TAGS,
  REQUIRED_SECTIONS,
  docPaths,
  internalPaths,
  missingPaths,
  missingSections,
  normalizePath,
  openapiPaths,
  pathRefs,
  run,
  secretLike,
  staleTerms,
  unknownCodes,
  unknownPermissions,
} from './docs-check.ts';

describe('[testing] docs checker', () => {
  test('requires the eight sections', () => assert.deepEqual(missingSections('## Purpose\n## Behaviour\n## API\n'), ['Data model', 'Modules and components', 'Limits', 'Errors', 'Extension points']));
  test('reports a referenced path that does not exist', () =>
    assert.deepEqual(missingPaths(pathRefs('See `apps/server/src/modules/rows/row-writer.ts:40` and `apps/server/src/gone.ts`.'), p => p.endsWith('row-writer.ts')), ['apps/server/src/gone.ts']));
  test('normalizes route params', () => { assert.equal(normalizePath('/v1/tables/:id/rows/:rowId'), '/v1/tables/{}/rows/{}'); assert.equal(normalizePath('/v1/tables/{id}/rows/'), '/v1/tables/{}/rows'); });
  test('reports documented paths missing from OpenAPI', () => {
    const api = openapiPaths({ paths: { '/v1/tables/{id}/rows': {} } });
    assert.deepEqual([...docPaths('GET `/v1/tables/:id/rows` and `/v1/tables/:id/rowz`')].filter(p => !api.has(p)), ['/v1/tables/{}/rowz']);
  });
  test('reports OpenAPI paths no doc mentions', () => { const api = openapiPaths({ paths: { '/v1/a': {}, '/v1/b/{id}': {} } }); assert.deepEqual([...api].filter(p => !docPaths('`/v1/a`').has(p)), ['/v1/b/{}']); });
  test('reports unknown error codes', () => assert.deepEqual(unknownCodes('Fails with PT409 `row_conflict`.\n## Errors\n- `not_found`\n- `bogus_code`'), ['row_conflict', 'bogus_code']));
  test('reports unknown permission keys', () => assert.deepEqual(unknownPermissions('needs `manage_tables` or `manage_everything`'), ['manage_everything']));
  test('flags secret-looking strings', () => { assert.equal(secretLike('key sb_secret_abcdEFGH1234').length, 1); assert.equal(secretLike('password123 on port 55321').length, 0); });
  test('stale v2 terms are flagged unless the line is about v2', () => assert.deepEqual(staleTerms('Uses callRpc here.\nIn v2 apply_transition ran in SQL.'), ['callRpc']));
  test('knows all 22 feature tags', () => assert.equal(FEATURE_TAGS.length, 22));
});

describe('[testing] docs checker: repo path references', () => {
  test('strips :line and :from-to suffixes', () =>
    assert.deepEqual(pathRefs('`scripts/db.mjs:12` and `docs/reference/features/rows.md:10-20`'), ['scripts/db.mjs', 'docs/reference/features/rows.md']));
  test('expands {a,b} braces', () =>
    assert.deepEqual(pathRefs('`apps/server/src/modules/{tables,rows}/`'), ['apps/server/src/modules/tables', 'apps/server/src/modules/rows']));
  test('strips glob segments back to the deepest literal directory', () => {
    assert.deepEqual(pathRefs('`scripts/**/*.test.{mjs,ts}`'), ['scripts']);
    assert.deepEqual(pathRefs('`supabase/migrations/*.sql` and `apps/server/src/modules/rows/*.ts`'), ['supabase/migrations', 'apps/server/src/modules/rows']);
  });
  test('placeholders cut back to the literal directory; spans with spaces check their first word', () =>
    assert.deepEqual(pathRefs('`docs/reference/features/<tag>.md`, `scripts/db.mjs test`, `apps/server/src/x.spec.ts › "a test"`, `apps/server/src/main.ts`'), ['docs/reference/features', 'scripts/db.mjs', 'apps/server/src/x.spec.ts', 'apps/server/src/main.ts']));
  test('drops #fragments and trailing punctuation inside the span', () =>
    assert.deepEqual(pathRefs('`docs/reference/features/rows.md.`, `apps/server/src/main.ts,` and `packages/types/src/errors.ts#L3`'), ['docs/reference/features/rows.md', 'apps/server/src/main.ts', 'packages/types/src/errors.ts']));
  test('ignores fenced code blocks', () =>
    assert.deepEqual(pathRefs('```sh\nnode `scripts/in-fence.mjs`\n```\nthen `scripts/db.mjs`'), ['scripts/db.mjs']));
  test('only repo-root prefixes count', () =>
    assert.deepEqual(pathRefs('`src/main.ts`, `node_modules/x`, `apps/ops/`, `packages/types/src/index.ts`'), ['apps/ops', 'packages/types/src/index.ts']));
  test('missingPaths keeps order and dedupes', () =>
    assert.deepEqual(missingPaths(['a/x', 'a/y', 'a/x'], () => false), ['a/x', 'a/y']));
});

describe('[testing] docs checker: /v1 paths', () => {
  test('finds paths in backticks, plain text and HTML', () =>
    assert.deepEqual([...docPaths('`GET /v1/a/:id`, then POST /v1/b. <code>/v1/c/{ws}/d</code> and (see /v1/e/)')], ['/v1/a/{}', '/v1/b', '/v1/c/{}/d', '/v1/e']));
  test('strips query strings and trailing punctuation', () =>
    assert.deepEqual([...docPaths('`/v1/rows?limit=10`, /v1/runs; /v1/forms: and /v1/openapi.json.')], ['/v1/rows', '/v1/runs', '/v1/forms', '/v1/openapi.json']));
  test('treats <name> segments as params and ignores /v1 inside other paths', () =>
    assert.deepEqual([...docPaths('/v1/tables/<id>/rows and /auth/v1/.well-known/jwks.json and http://127.0.0.1:3003/v1/openapi.json')], ['/v1/tables/{}/rows', '/v1/openapi.json']));
  test('an empty {} segment is a param, not the end of the path', () =>
    assert.deepEqual([...docPaths('`/v1/tables/{}/rows`')], ['/v1/tables/{}/rows']));
  test('openapiPaths normalizes templated segments', () =>
    assert.deepEqual([...openapiPaths({ paths: { '/v1/workspaces/{ws}/me': {}, '/v1/workspaces/': {} } })], ['/v1/workspaces/{}/me', '/v1/workspaces']));
});

describe('[testing] docs checker: error codes and permissions', () => {
  test('unknownCodes dedupes and keeps first-occurrence order', () =>
    assert.deepEqual(unknownCodes('PT409 `zzz_b`, PT422 aaa_a, PT409 `zzz_b`\n## Errors\n- `aaa_a` `ccc`'), ['zzz_b', 'aaa_a', 'ccc']));
  test('backticked tokens outside the Errors section are ignored', () =>
    assert.deepEqual(unknownCodes('## API\n`some_field`\n## Errors\n`bogus_code`\n## Limits\n`other_field`\n'), ['bogus_code']));
  test('the Errors section ends at the next level-2 heading, not level 3', () =>
    assert.deepEqual(unknownCodes('## Errors\n### Rows\n`bogus_a`\n## Extension points\n`bogus_b`'), ['bogus_a']));
  test('PT codes closed by a backtick only pair with an adjacent backticked code', () =>
    assert.deepEqual(unknownCodes('`PT422` with hint; `PT403` → `forbidden`; `PT409` `bogus_c`; <code>PT409 bogus_d</code>'), ['bogus_c', 'bogus_d']));
  test('prose after a PT code is not a code; a bare snake_case word is', () =>
    assert.deepEqual(unknownCodes('(PT403 with a specific code), PT403/PT422 code, PT409 bogus_e'), ['bogus_e']));
  test('non-code-shaped tokens in the Errors section are ignored', () =>
    assert.deepEqual(unknownCodes('## Errors\nSee `ERROR_CODES` in `packages/types/src/errors.ts` and `PT4xx`; `not_found`.'), []));
  test('unknownPermissions ignores known keys and non-permission tokens', () =>
    assert.deepEqual(unknownPermissions('`view_audit`, `export_data`, `view_everything`, `table_id`, view_nope'), ['view_everything']));
  test('unknownPermissions accepts platform permission keys', () =>
    assert.deepEqual(unknownPermissions('`manage_platform_jobs`, `manage_platform_widgets`'), ['manage_platform_widgets']));
  test('unknownPermissions reads <code> spans in HTML', () =>
    assert.deepEqual(unknownPermissions('<code>manage_widgets</code> <code>manage_tables</code>'), ['manage_widgets']));
});

describe('[testing] docs checker: secrets and stale terms', () => {
  test('catches a JWT-shaped string', () =>
    assert.equal(secretLike(`token ${['eyJhbGciOiJFUzI1NiIsInR5cCI6', 'eyJzdWIiOiIxMjM0NTY3ODkw'].join('.')}`).length, 1));
  test('catches a PEM private key header', () => {
    assert.equal(secretLike(`-----BEGIN ${'EC PRIVATE'} KEY-----\nMHc...`).length, 1);
    assert.equal(secretLike('-----BEGIN PUBLIC KEY-----').length, 0);
  });
  test('record = run is matched; V2 lines are ignored case-insensitively', () =>
    assert.deepEqual(staleTerms('Here record = run.\nV2: callRpc wrapped RPCs.\nparseRpcError is gone'), ['record = run', 'parseRpcError']));
  test('v2 must be a word', () => assert.deepEqual(staleTerms('a v20 run-files note'), ['run-files']));
});

describe('[testing] docs checker: @Internal() routes', () => {
  const controller = `
import { Controller, Get, Post } from '@nestjs/common';
/** Mentions @Internal() in a comment only. */
@Controller('v1/invokers')
export class InvokersController {
  @Get(':id')
  get() {}

  @Internal()
  @Post(':id/hook/:secret')
  hook() {}

  @Contract({
    body: X,
  })
  @Internal() @Put('sync/')
  sync() {}
}

@Internal()
@Controller('v1/jobs')
export class JobsController {
  @Post()
  tick() {}
  @Delete(':jobId')
  drop() {}
}
`;
  test('collects internal methods, class-level @Internal() and prefixes', () =>
    assert.deepEqual([...internalPaths([{ file: 'x.controller.ts', text: controller }])].sort(), ['/v1/invokers/sync', '/v1/invokers/{}/hook/{}', '/v1/jobs', '/v1/jobs/{}']));
  test('a controller with no @Internal() contributes nothing', () =>
    assert.equal(internalPaths([{ file: 'h.ts', text: "@Controller('health')\nclass H { @Get('ready') r() {} }" }]).size, 0));
});

// A fixture repo in a temp dir: feature docs, an OpenAPI file, a controller.
function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-check-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

function featureDoc(api: string): string {
  return REQUIRED_SECTIONS.map((s) => `## ${s}\n\n${s === 'API' ? api : 'Text.'}\n`).join('\n');
}

function runIn(root: string, argv: string[]) {
  const lines: string[] = [];
  const code = run(argv, { root, log: (s) => lines.push(s) });
  return { code, lines };
}

describe('[testing] docs checker: CLI', () => {
  test('reports documented paths missing from OpenAPI and undocumented OpenAPI paths', async () => {
    const root = fixture({
      'docs/reference/features/rows.md': featureDoc('`GET /v1/tables/:id/rows` and `/v1/tables/:id/rowz`'),
      'docs/reference/features/tables.md': featureDoc('None.'),
      'api.json': JSON.stringify({ openapi: '3.1.0', paths: { '/v1/tables/{id}/rows': {}, '/v1/undocumented': {} } }),
    });
    const { code, lines } = runIn(root, ['--openapi', 'api.json', '--only', 'rows,tables']);
    assert.equal(await code, 1);
    assert.ok(lines.includes('docs/reference/features/rows.md: unknown-path: /v1/tables/{}/rowz'), lines.join('\n'));
    assert.ok(lines.includes('api.json: undocumented-path: /v1/undocumented'), lines.join('\n'));
    assert.equal(lines.filter((l) => l.includes(': unknown-path: ') || l.includes(': undocumented-path: ')).length, 2);
    assert.equal(lines.at(-1), 'docs-check: 2 problem(s) — undocumented-path 1, unknown-path 1');
  });

  test('a clean fixture exits 0', async () => {
    const root = fixture({
      'docs/reference/features/rows.md': featureDoc('`GET /v1/tables/:id/rows`, see `docs/reference/features/rows.md` and [tables](tables.md#api)'),
      'docs/reference/features/tables.md': featureDoc('`POST /v1/tables`'),
      'api.json': JSON.stringify({ openapi: '3.1.0', paths: { '/v1/tables/{id}/rows': {}, '/v1/tables': {}, '/v1/hooks/{secret}': {} } }),
      'apps/server/src/modules/hooks/hooks.controller.ts': "@Controller('v1/hooks')\nclass C {\n  @Internal()\n  @Post(':secret')\n  hook() {}\n}\n",
    });
    const { code, lines } = runIn(root, ['--openapi', 'api.json', '--only', 'rows,tables']);
    assert.equal(await code, 0, lines.join('\n'));
    assert.equal(lines.at(-1), 'docs-check: ok');
  });

  test('coverage counts feature docs outside --only', async () => {
    const root = fixture({
      'docs/reference/features/rows.md': featureDoc('`/v1/rows`'),
      'docs/reference/features/tables.md': featureDoc('`/v1/tables` and a broken `apps/nope.ts`'),
      'api.json': JSON.stringify({ paths: { '/v1/rows': {}, '/v1/tables': {} } }),
    });
    const { code, lines } = runIn(root, ['--openapi', 'api.json', '--only', 'rows']);
    assert.equal(await code, 0, lines.join('\n'));
  });

  test('reports a missing feature doc, missing sections, paths, codes, permissions, links', async () => {
    const root = fixture({
      'docs/reference/features/rows.md': '## Purpose\n\nSee `apps/gone.ts`, [x](./nope.md), [web](https://x.test/a.md), PT409 `row_conflict`, `manage_everything`.\n',
    });
    const { code, lines } = runIn(root, ['--only', 'rows,tables']);
    assert.equal(await code, 1);
    for (const l of [
      'docs/reference/features/tables.md: missing-doc: no feature doc for tag tables',
      'docs/reference/features/rows.md: missing-section: Behaviour',
      'docs/reference/features/rows.md: missing-path: apps/gone.ts',
      'docs/reference/features/rows.md: broken-link: ./nope.md',
      'docs/reference/features/rows.md: unknown-code: row_conflict',
      'docs/reference/features/rows.md: unknown-permission: manage_everything',
    ]) assert.ok(lines.includes(l), `${l}\n---\n${lines.join('\n')}`);
    assert.ok(!lines.some((l) => l.includes('https://')));
  });

  test('--openapi pointing at a missing file is a problem; no --openapi only logs a notice', async () => {
    const root = fixture({ 'docs/reference/features/rows.md': featureDoc('`/v1/anything`') });
    const missing = runIn(root, ['--openapi', 'nope.json', '--only', 'rows']);
    assert.equal(await missing.code, 1);
    assert.ok(missing.lines.includes('nope.json: openapi: file not found'), missing.lines.join('\n'));
    const skipped = runIn(root, ['--only', 'rows']);
    assert.equal(await skipped.code, 0, skipped.lines.join('\n'));
    assert.ok(skipped.lines.some((l) => /skipping OpenAPI checks/.test(l)));
  });

  test('architecture pages and README: stale terms, secrets (redacted), links', async () => {
    const secret = ['sb', 'secret', 'abcdEFGH12345678'].join('_');
    const root = fixture({
      'docs/reference/features/rows.md': featureDoc('None.'),
      'docs/architecture/deep-dives/engine.md': `Uses callRpc.\nIn v2 callRpc was used.\nKey ${secret}\n[ok](../../reference/features/rows.md) [bad](img/none.png)\n`,
      'docs/architecture/README.md': 'Architecture index. [ok](deep-dives/engine.md)\n',
      'docs/architecture/atlas/notes.md': 'Generated: callRpc and [bad](none.png)\n',
      'README.md': 'See `scripts/missing.mjs`.\n',
    });
    assert.equal(runIn(root, ['--only', 'rows']).code, 0, '--only selects feature docs; architecture pages are skipped');
    const { code, lines } = runIn(root, []);
    assert.equal(await code, 1);
    for (const l of [
      'docs/architecture/deep-dives/engine.md: stale-term: callRpc',
      'docs/architecture/deep-dives/engine.md: broken-link: img/none.png',
      'README.md: missing-path: scripts/missing.mjs',
    ]) assert.ok(lines.includes(l), `${l}\n---\n${lines.join('\n')}`);
    assert.equal(lines.filter((l) => l.includes(': stale-term: ')).length, 1);
    assert.ok(!lines.some((l) => l.startsWith('docs/architecture/atlas/')), 'the generated atlas is skipped');
    assert.ok(lines.some((l) => l.startsWith('docs/architecture/deep-dives/engine.md: secret: ')));
    assert.ok(!lines.some((l) => l.includes(secret)), 'secret values are never printed');
  });

  test('--html checks the design page for /v1 paths, codes and permissions', async () => {
    const root = fixture({
      'docs/reference/features/rows.md': featureDoc('`/v1/rows`'),
      'design.html': '<p><code>GET /v1/rows</code>, <code>/v1/rowz</code>, <code>PT409 row_conflict</code>, <code>manage_widgets</code></p>',
      'api.json': JSON.stringify({ paths: { '/v1/rows': {} } }),
    });
    const { code, lines } = runIn(root, ['--openapi', 'api.json', '--only', 'rows', '--html', 'design.html']);
    assert.equal(await code, 1);
    for (const l of ['design.html: unknown-path: /v1/rowz', 'design.html: unknown-code: row_conflict', 'design.html: unknown-permission: manage_widgets'])
      assert.ok(lines.includes(l), `${l}\n---\n${lines.join('\n')}`);
  });
});
