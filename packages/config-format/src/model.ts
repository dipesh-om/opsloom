import type { Issue } from './canonical.ts';
import type { AccessTestFile } from './schemas/access-test.ts';
import type { AttributeFile } from './schemas/attributes.ts';
import type { ConnectorFile } from './schemas/connector.ts';
import type { EnvironmentFile } from './schemas/environment.ts';
import type { FormFile } from './schemas/form.ts';
import type { FunctionTestsFile } from './schemas/function-tests.ts';
import type { FunctionFile } from './schemas/function.ts';
import type { InflowConnectionFile } from './schemas/inflow-connection.ts';
import type { InflowMappingFile } from './schemas/inflow-mapping.ts';
import type { InflowSyncFile } from './schemas/inflow-sync.ts';
import type { ManifestFile } from './schemas/manifest.ts';
import type { OperationFile } from './schemas/operation.ts';
import type { RenameEntry } from './schemas/renames.ts';
import type { ReportFile } from './schemas/report.ts';
import type { RoleFile } from './schemas/role.ts';
import type { RowsFile } from './schemas/rows.ts';
import type { RuleTestsFile } from './schemas/rule-tests.ts';
import type { RuleFile } from './schemas/rule.ts';
import type { SampleFile } from './schemas/sample.ts';
import type { SettingsFile } from './schemas/settings.ts';
import type { TableAccessFile } from './schemas/table-access.ts';
import type { TableFile } from './schemas/table.ts';
import type { TransitionFile } from './schemas/transition.ts';
import type { ViewFile } from './schemas/view.ts';
import type { WorkflowFile } from './schemas/workflow.ts';

export type {
  AccessTestFile, AttributeFile, ConnectorFile, EnvironmentFile, FormFile, FunctionFile, FunctionTestsFile, InflowConnectionFile, InflowMappingFile,
  InflowSyncFile, ManifestFile, OperationFile, RenameEntry, ReportFile, RoleFile, RowsFile, RuleFile, RuleTestsFile, SampleFile, SettingsFile,
  TableAccessFile, TableFile, TransitionFile, ViewFile, WorkflowFile,
};

export interface TableBundle {
  table: TableFile;
  access: TableAccessFile;
  views: Record<string, ViewFile>;
  rows?: RowsFile;
}
export interface WorkflowBundle {
  workflow: WorkflowFile;
  transitions: Record<string, TransitionFile>;
  samples: Record<string, SampleFile>;
}
export interface FunctionBundle {
  meta: FunctionFile;
  code: string;
  tests: FunctionTestsFile;
}
export interface RuleBundle {
  rule: RuleFile;
  tests: RuleTestsFile;
}
export interface ConnectorBundle {
  connector: ConnectorFile;
  operations: Record<string, OperationFile>;
}
export interface InflowBundle {
  connection: InflowConnectionFile;
  sync: InflowSyncFile;
  mapping: InflowMappingFile;
}

/** The whole package in memory. Record keys are the object keys (folder and file names). */
export interface PackageModel {
  manifest: ManifestFile;
  environments: Record<string, EnvironmentFile>;
  settings: SettingsFile;
  attributes: AttributeFile[];
  roles: Record<string, RoleFile>;
  renames: RenameEntry[];
  tables: Record<string, TableBundle>;
  workflows: Record<string, WorkflowBundle>;
  forms: Record<string, FormFile>;
  functions: Record<string, FunctionBundle>;
  rules: Record<string, RuleBundle>;
  reports: Record<string, ReportFile>;
  connectors: Record<string, ConnectorBundle>;
  inflows: Record<string, InflowBundle>;
  accessTests: Record<string, AccessTestFile>;
}

/** Relative path (always `/`) to file text. */
export type PackageFiles = Map<string, string>;

export interface ParseResult {
  model: PackageModel;
  issues: Issue[];
}

export type ObjectKind =
  | 'settings' | 'attribute' | 'role' | 'table' | 'column' | 'tableAccess' | 'view' | 'rows' | 'workflow' | 'form' | 'function' | 'rule' | 'report'
  | 'connector' | 'operation' | 'inflow' | 'accessTest' | 'module' | 'state' | 'transition' | 'environment';

/** The identity of an object across environments: `kind:key` (columns `column:table.col`, rows `rows:table.rowKey`, operations `operation:connector.op`, states `state:workflow.state`). */
export function objectId(kind: ObjectKind, key: string): string {
  return `${kind}:${key}`;
}

export const FILE_KINDS = [
  'manifest', 'environment', 'settings', 'attributes', 'role', 'renames', 'table', 'table-access', 'view', 'rows', 'workflow', 'transition', 'sample', 'form',
  'function', 'function-tests', 'rule', 'rule-tests', 'report', 'connector', 'operation', 'inflow-connection', 'inflow-sync', 'inflow-mapping', 'access-test',
] as const;
export type FileKind = (typeof FILE_KINDS)[number];

/** Top-level key order of each file kind; any other key follows alphabetically, nested keys are alphabetical. */
export const FIELD_ORDER: Record<FileKind, readonly string[]> = {
  manifest: ['name', 'formatVersion', 'minPlatformVersion', 'description'],
  environment: ['key', 'server', 'workspace', 'lock', 'values', 'secrets', 'schedules', 'allowedHosts', 'mocks'],
  settings: ['timezone', 'businessHours', 'branding', 'modules', 'defaultRoleKeys', 'rules', 'reports', 'mfaRequiredRoles'],
  attributes: ['attributes'],
  role: ['key', 'name', 'description', 'permissions', 'memberScope', 'moduleAccess'],
  renames: ['renames'],
  table: ['key', 'module', 'name', 'singularName', 'description', 'icon', 'color', 'position', 'recordPrefix', 'titleColumn', 'data', 'rowKey', 'settings', 'columns', 'checks'],
  'table-access': ['grants', 'columns'],
  view: ['key', 'name', 'isDefault', 'filters', 'sorts', 'search', 'groupBy', 'columns'],
  rows: ['rows'],
  workflow: ['format', 'formatVersion', 'status', 'workflow', 'version', 'states', 'timers', 'emitters', 'bindings', 'invokers', 'access', 'stateLocks'],
  transition: ['key', 'name', 'fromStateKey', 'toStateKey', 'formKey', 'isAutomatic', 'systemOnly', 'bulkCapable', 'optional', 'priority', 'condition', 'allowedRoles', 'checks', 'preCalls', 'transforms', 'mappings', 'commitEffects'],
  sample: ['key', 'name', 'transition', 'actor', 'input', 'expected'],
  form: ['key', 'status', 'name', 'description', 'table', 'settings', 'sections', 'actions'],
  function: ['key', 'status', 'name', 'description', 'inputSchema', 'outputSchema', 'usedBy'],
  'function-tests': ['tests'],
  rule: ['key', 'status', 'name', 'description', 'kind', 'effectiveFrom', 'inputs', 'params', 'output', 'body'],
  'rule-tests': ['tests'],
  report: ['key', 'name', 'description', 'definition', 'schedule', 'refreshOnChange', 'debounceSeconds', 'access'],
  connector: ['key', 'name', 'description', 'baseUrl', 'authType', 'authConfig', 'secret', 'defaultHeaders', 'timeoutMs', 'enabled'],
  operation: ['key', 'name', 'description', 'method', 'path', 'query', 'headers', 'body', 'inputs', 'outputMapping', 'outputSchema', 'successCondition', 'errorMessage', 'readOnly', 'idempotent'],
  'inflow-connection': ['connector', 'name', 'config', 'secret'],
  'inflow-sync': ['key', 'name', 'table', 'stream', 'params', 'filters', 'trigger', 'scheduleCron', 'upsertKey', 'mode', 'cursorField', 'onDelete', 'enabled', 'asOf', 'requireApproval', 'webhookSignature'],
  'inflow-mapping': ['mapping'],
  'access-test': ['key', 'description', 'role', 'table', 'actions', 'columns'],
};
