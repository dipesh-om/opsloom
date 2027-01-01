import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { STATE_KIND_COLORS, UnpublishPreviewSchema, UnpublishWorkflowVersionRequestSchema, UnpublishWorkflowVersionResultSchema, VersionStatusEnum, WorkflowVersionDTOSchema } from './index.ts';

const version = (status: string) => ({
  id: 'v1', workflowId: 'w1', version: 2, status, inputSchema: null, runVariablesSchema: null,
  startFormId: null, startFormVersionId: null, publishedAt: '2026-10-01T00:00:00Z', publishedBy: 'u1',
});

describe('[platform] engine types', () => {
  test('STATE_KIND_COLORS: the one colour each state kind starts with (grey, blue, green, red)', () => {
    assert.deepEqual(STATE_KIND_COLORS, { initial: '#64748b', normal: '#2563eb', final: '#16a34a', error: '#dc2626' });
  });

  test('engine types: VersionStatusEnum accepts retired and WorkflowVersionDTO parses a retired version', () => {
    assert.deepEqual(VersionStatusEnum.options, ['draft', 'published', 'archived', 'retired']);
    assert.equal(VersionStatusEnum.safeParse('retired').success, true);
    assert.equal(VersionStatusEnum.safeParse('unpublished').success, false);
    assert.equal(WorkflowVersionDTOSchema.parse(version('retired')).status, 'retired');
  });

  test('baseline: workflow_versions.status has no CHECK constraint and lock_published_graph blocks every non-draft status', () => {
    const sql = readFileSync(fileURLToPath(new URL('../../../db/migrations/0001_init.sql', import.meta.url)), 'utf8');
    const table = /CREATE TABLE public\.workflow_versions \(([\s\S]*?)\n\);/.exec(sql)?.[1] ?? '';
    assert.ok(table.includes('status text'), 'workflow_versions.status is a text column');
    for (const m of table.matchAll(/CONSTRAINT\s+\w+\s+CHECK\s*\(([\s\S]*?)\)(?:,\n|\n)/g)) {
      // a CHECK on the status column would have to list retired
      if (/\bstatus\b/.test(m[1]!.replace(/\w*_status\b/g, ''))) assert.ok(m[1]!.includes('retired'), 'a status CHECK must include retired');
    }
    const fn = /CREATE FUNCTION private\.lock_published_graph\(\)[\s\S]*?\$\$;/.exec(sql)?.[0] ?? '';
    assert.ok(fn.includes("v.status <> 'draft'"), 'the graph lock blocks every status except draft, retired included');
  });

  test('engine types: UnpublishWorkflowVersionRequest defaults fallback to auto, bounds the reason and refuses unknown keys', () => {
    assert.deepEqual(UnpublishWorkflowVersionRequestSchema.parse({}), { fallback: 'auto' });
    assert.deepEqual(UnpublishWorkflowVersionRequestSchema.parse({ fallback: 'none', reason: 'wrong fee table in v3' }), { fallback: 'none', reason: 'wrong fee table in v3' });
    assert.equal(UnpublishWorkflowVersionRequestSchema.safeParse({ fallback: 'previous' }).success, false);
    assert.equal(UnpublishWorkflowVersionRequestSchema.safeParse({ reason: '   ' }).success, false);
    assert.equal(UnpublishWorkflowVersionRequestSchema.parse({ reason: '  typo  ' }).reason, 'typo');
    assert.equal(UnpublishWorkflowVersionRequestSchema.safeParse({ reason: '' }).success, false);
    assert.equal(UnpublishWorkflowVersionRequestSchema.safeParse({ reason: 'x'.repeat(501) }).success, false);
    assert.equal(UnpublishWorkflowVersionRequestSchema.safeParse({ reason: 'x'.repeat(500) }).success, true);
    assert.equal(UnpublishWorkflowVersionRequestSchema.safeParse({ extra: 1 }).success, false);
  });

  test('engine types: UnpublishWorkflowVersionResult parses a fallback, a skipped fallback and a plain none, and refuses an unknown gate', () => {
    const base = { changed: true, version: version('retired'), openRuns: 40, statusSync: 'queued' };
    const landed = { ...base, published: { id: 'v0', version: 1 }, fallback: { requested: 'auto', versionId: 'v0', version: 1, skipped: null } };
    assert.equal(UnpublishWorkflowVersionResultSchema.parse(landed).published?.version, 1);
    const skipped = { ...base, statusSync: 'none', published: null, fallback: { requested: 'auto', versionId: null, version: null, skipped: { gates: ['validation', 'open_run_states'] } } };
    assert.deepEqual(UnpublishWorkflowVersionResultSchema.parse(skipped).fallback.skipped, { gates: ['validation', 'open_run_states'] });
    const none = { ...base, statusSync: 'none', published: null, fallback: { requested: 'none', versionId: null, version: null, skipped: null } };
    assert.equal(UnpublishWorkflowVersionResultSchema.parse(none).published, null);
    assert.equal(UnpublishWorkflowVersionResultSchema.safeParse({ ...skipped, fallback: { ...skipped.fallback, skipped: { gates: ['bogus'] } } }).success, false);
    assert.equal(UnpublishWorkflowVersionResultSchema.safeParse({ ...none, statusSync: 'later' }).success, false);
    assert.equal(UnpublishWorkflowVersionResultSchema.safeParse({ ...none, openRuns: -1 }).success, false);
  });

  test('engine types: UnpublishPreview is the result plus the bound table and the enabled invoker counts, and refuses unknown keys', () => {
    const base = { changed: false, version: version('published'), openRuns: 3, statusSync: 'queued', published: { id: 'v0', version: 1 }, fallback: { requested: 'auto', versionId: 'v0', version: 1, skipped: null } };
    const ok = { ...base, boundTable: { tableId: 't1', startPolicy: 'on_create', autoStarts: true }, enabledInvokers: { webhook: 1, schedule: 2 } };
    assert.deepEqual(UnpublishPreviewSchema.parse(ok).enabledInvokers, { webhook: 1, schedule: 2 });
    assert.equal(UnpublishPreviewSchema.parse({ ...ok, boundTable: null, enabledInvokers: {} }).boundTable, null);
    assert.equal(UnpublishPreviewSchema.safeParse({ ...base }).success, false);
    assert.equal(UnpublishPreviewSchema.safeParse({ ...ok, enabledInvokers: { webhook: -1 } }).success, false);
    assert.equal(UnpublishPreviewSchema.safeParse({ ...ok, extra: 1 }).success, false);
  });
});
