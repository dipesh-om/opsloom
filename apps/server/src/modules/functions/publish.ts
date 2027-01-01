// Track L Task 6 (R24, R26): publish gating — a draft can only become the published version once its schemas are
// well-formed `TypeSchema` and its own tests pass.
import { typeMismatchMessage } from '@wb/functions';
import { createHash } from 'node:crypto';
import { type FunctionTestReport, type FunctionVersion, type TypeIssue, TypeSchemaSchema } from '@wb/types';
import type { Transaction } from 'kysely';
import type { z } from 'zod';
import { canonicalJson } from '../../common/canonical-json';
import { notFound, PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { toFunctionVersion } from './dto';
import type { FunctionPool } from './pool';
import { runTests } from './tests-runner';

function zodIssuesToTypeIssues(label: string, error: z.ZodError): TypeIssue[] {
  return error.issues.map((i) => ({ path: [label, ...i.path.map(String)].filter(Boolean).join('.'), expected: 'TypeSchema', message: i.message }));
}

/** `inputSchema`/`outputSchema` not a valid `TypeSchema` (e.g. rows written before this check existed, or by raw SQL). */
function checkSchemaShapes(inputSchema: unknown, outputSchema: unknown): TypeIssue[] {
  const issues: TypeIssue[] = [];
  const input = TypeSchemaSchema.safeParse(inputSchema);
  if (!input.success) issues.push(...zodIssuesToTypeIssues('inputSchema', input.error));
  const output = TypeSchemaSchema.safeParse(outputSchema);
  if (!output.success) issues.push(...zodIssuesToTypeIssues('outputSchema', output.error));
  return issues;
}

/** A test report bound to the exact content it was produced for (`contentHash`, see `functionContentHash`). */
export type PrecheckedFunctionReport = FunctionTestReport & { contentHash: string };

/**
 * sha256 hex of the canonical JSON of what the tests exercise: both schemas, the code and the test cases (not the ids, so a report can be
 * produced for content that has no version row yet). A report is only valid for a publish while this still equals the hash it was produced for.
 */
export function functionContentHash(v: Pick<FunctionVersion, 'inputSchema' | 'outputSchema' | 'code' | 'tests'>): string {
  return createHash('sha256')
    .update(canonicalJson({ inputSchema: v.inputSchema, outputSchema: v.outputSchema, code: v.code, tests: v.tests }))
    .digest('hex');
}

/** Runs the tests of a version's content (outside any transaction) and binds the report to the content hash, for `publishPrecheckedFunctionVersion`. */
export async function precheckFunctionVersion(
  content: Pick<FunctionVersion, 'inputSchema' | 'outputSchema' | 'code' | 'tests'>,
  pool: FunctionPool,
  now: string,
): Promise<PrecheckedFunctionReport> {
  const version = { id: 'precheck', functionId: 'precheck', version: 0, status: 'draft', publishedAt: null, ...content } as FunctionVersion;
  return { ...(await runTests(version, pool, now)), contentHash: functionContentHash(content) };
}

/**
 * `POST /v1/function-versions/:id/publish` (02 §3): locks the version and its function row (concurrent publish
 * safety), then in order: `not_draft` (409) unless the version is a draft; `type_mismatch` (422, boundary
 * `function:<key> schema`) unless both schemas are valid `TypeSchema`; `tests_failed` "Add at least one test" (422)
 * with no test cases; `tests_failed` (422, details `{report}`) if any test fails. On success the previous published
 * version (if any) is archived (status-only update, the only change `lock_function_version` allows on a non-draft
 * row), this version becomes `published` (`published_at`, `published_by`) and `functions.published_version_id` is
 * updated — all in the caller's transaction.
 */
export function publishFunctionVersion(tx: Transaction<DB>, ctx: TenantContext, pool: FunctionPool, versionId: string): Promise<FunctionVersion> {
  return publishWith(tx, ctx, versionId, (dto) => runTests(dto, pool, new Date().toISOString()));
}

/**
 * Like `publishFunctionVersion`, but the tests ran BEFORE the transaction (`precheckFunctionVersion`): the locked version's content hash must
 * equal `report.contentHash` (409 `conflict`, reason `report_mismatch`, otherwise: the version changed, or the report is for another
 * version), and the report must be ok (422 `tests_failed`). The sandbox is not run inside the transaction.
 */
export function publishPrecheckedFunctionVersion(tx: Transaction<DB>, ctx: TenantContext, versionId: string, report: PrecheckedFunctionReport): Promise<FunctionVersion> {
  return publishWith(tx, ctx, versionId, async (dto) => {
    if (typeof report?.contentHash !== 'string' || report.contentHash !== functionContentHash(dto)) {
      throw new PlatformError('conflict', 'The test report is not for the current content of this version; run the tests again', { reason: 'report_mismatch' });
    }
    return report;
  });
}

async function publishWith(tx: Transaction<DB>, ctx: TenantContext, versionId: string, reportFor: (dto: FunctionVersion) => Promise<FunctionTestReport>): Promise<FunctionVersion> {
  // Lock order function → version (as draft() and saveInTx take it): the unlocked peek reads only the immutable `function_id`.
  const peek = await tx.selectFrom('function_versions').select('function_id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', versionId).executeTakeFirst();
  if (!peek) throw notFound();
  const fn = await tx
    .selectFrom('functions')
    .selectAll()
    .where('workspace_id', '=', ctx.workspaceId)
    .where('id', '=', peek.function_id)
    .forUpdate()
    .executeTakeFirst();
  if (!fn) throw notFound();
  const version = await tx
    .selectFrom('function_versions')
    .selectAll()
    .where('workspace_id', '=', ctx.workspaceId)
    .where('id', '=', versionId)
    .forUpdate()
    .executeTakeFirst();
  if (!version) throw notFound();
  if (version.status !== 'draft') throw new PlatformError('not_draft', 'Only a draft version can be published');

  const boundary = `function:${fn.key} schema`;
  const schemaIssues = checkSchemaShapes(version.input_schema, version.output_schema);
  if (schemaIssues.length > 0) {
    throw new PlatformError('type_mismatch', typeMismatchMessage(boundary, schemaIssues), { boundary, issues: schemaIssues });
  }

  const versionDto = toFunctionVersion(version);
  if (versionDto.tests.length === 0) throw new PlatformError('tests_failed', 'Add at least one test');

  const report = await reportFor(versionDto);
  if (!report.ok) throw new PlatformError('tests_failed', 'One or more tests failed', { report });

  if (fn.published_version_id) {
    await tx
      .updateTable('function_versions')
      .set({ status: 'archived' })
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', fn.published_version_id)
      .execute();
  }

  const published = await tx
    .updateTable('function_versions')
    .set({ status: 'published', published_at: new Date(), published_by: ctx.actor.userId })
    .where('workspace_id', '=', ctx.workspaceId)
    .where('id', '=', versionId)
    .returningAll()
    .executeTakeFirstOrThrow();

  await tx
    .updateTable('functions')
    .set({ published_version_id: versionId })
    .where('workspace_id', '=', ctx.workspaceId)
    .where('id', '=', fn.id)
    .execute();

  return toFunctionVersion(published);
}
