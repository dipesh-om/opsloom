// Row → DTO mappers shared by functions.service.ts (Task 5) and publish.ts (Task 6); split out so publish.ts does
// not import functions.service.ts (which imports publish.ts back for the publish endpoint).
import type { FunctionDefinition, FunctionTestCase, FunctionVersion, TypeSchema } from '@wb/types';
import type { Selectable } from 'kysely';
import type { Functions, FunctionVersions } from '../../db/schema.generated';

type FunctionRow = Selectable<Functions>;
type VersionRow = Selectable<FunctionVersions>;

const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());

export function toFunctionDefinition(r: FunctionRow): FunctionDefinition {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    key: r.key,
    name: r.name,
    description: r.description,
    publishedVersionId: r.published_version_id,
    archivedAt: iso(r.archived_at),
  };
}

export function toFunctionVersion(r: VersionRow): FunctionVersion {
  return {
    id: r.id,
    functionId: r.function_id,
    version: r.version,
    status: r.status as FunctionVersion['status'],
    inputSchema: r.input_schema as unknown as TypeSchema,
    outputSchema: r.output_schema as unknown as TypeSchema,
    code: r.code,
    tests: r.tests as unknown as FunctionTestCase[],
    publishedAt: iso(r.published_at),
  };
}
