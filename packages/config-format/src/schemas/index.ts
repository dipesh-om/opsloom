import type { z } from 'zod';
import type { FileKind } from '../model.ts';
import { strictDeep } from './common.ts';
import { AccessTestFileSchema } from './access-test.ts';
import { AttributesFileSchema } from './attributes.ts';
import { ConnectorFileSchema } from './connector.ts';
import { EnvironmentFileSchema } from './environment.ts';
import { FormFileSchema } from './form.ts';
import { FunctionTestsFileSchema } from './function-tests.ts';
import { FunctionFileSchema } from './function.ts';
import { InflowConnectionFileSchema } from './inflow-connection.ts';
import { InflowMappingFileSchema } from './inflow-mapping.ts';
import { InflowSyncFileSchema } from './inflow-sync.ts';
import { ManifestFileSchema } from './manifest.ts';
import { OperationFileSchema } from './operation.ts';
import { RenamesFileSchema } from './renames.ts';
import { ReportFileSchema } from './report.ts';
import { RoleFileSchema } from './role.ts';
import { RowsFileSchema } from './rows.ts';
import { RuleTestsFileSchema } from './rule-tests.ts';
import { RuleFileSchema } from './rule.ts';
import { SampleFileSchema } from './sample.ts';
import { SettingsFileSchema } from './settings.ts';
import { TableAccessFileSchema } from './table-access.ts';
import { TableFileSchema } from './table.ts';
import { TransitionFileSchema } from './transition.ts';
import { ViewFileSchema } from './view.ts';
import { WorkflowFileSchema } from './workflow.ts';

/** The zod schema of the whole file, per file kind (the JSON Schemas in `schemas/` are generated from these). */
const LOOSE: Record<FileKind, z.ZodType> = {
  manifest: ManifestFileSchema,
  environment: EnvironmentFileSchema,
  settings: SettingsFileSchema,
  attributes: AttributesFileSchema,
  role: RoleFileSchema,
  renames: RenamesFileSchema,
  table: TableFileSchema,
  'table-access': TableAccessFileSchema,
  view: ViewFileSchema,
  rows: RowsFileSchema,
  workflow: WorkflowFileSchema,
  transition: TransitionFileSchema,
  sample: SampleFileSchema,
  form: FormFileSchema,
  function: FunctionFileSchema,
  'function-tests': FunctionTestsFileSchema,
  rule: RuleFileSchema,
  'rule-tests': RuleTestsFileSchema,
  report: ReportFileSchema,
  connector: ConnectorFileSchema,
  operation: OperationFileSchema,
  'inflow-connection': InflowConnectionFileSchema,
  'inflow-sync': InflowSyncFileSchema,
  'inflow-mapping': InflowMappingFileSchema,
  'access-test': AccessTestFileSchema,
};

/** The schema of every file kind; every nested object rejects unknown keys. */
export const FILE_SCHEMAS = Object.fromEntries(Object.entries(LOOSE).map(([k, v]) => [k, strictDeep(v)])) as Record<FileKind, z.ZodType>;
