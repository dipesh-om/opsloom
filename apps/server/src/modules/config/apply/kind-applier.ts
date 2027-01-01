import type { Change, ObjectKind, PackageModel } from '@wb/config-format';
import type { Transaction } from 'kysely';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import type { ColumnRenameService } from '../../tables/rename-column';
import type { TablesService } from '../../tables/tables.service';
import type { TableCatalog } from '../../tables/table-catalog';
import type { RowWriter } from '../../rows/row-writer';
import type { AccessService } from '../../access/access.service';
import type { ViewsService } from '../../tables/views/views.service';
import type { GrantsService } from '../../access/grants.service';
import type { AttributesService } from '../../workspace/attributes.service';
import type { RolesService } from '../../workspace/roles.service';
import type { WorkspacesService } from '../../workspace/workspaces.service';
import type { BindingsService, InvokersService, PublishService, WorkflowSamplesService, WorkflowsService } from '../../engine/engine.service';
import type { WorkflowAccessService } from '../../access/workflow-access.service';
import type { FormsService } from '../../forms/forms.service';
import type { FunctionsService } from '../../functions/functions.service';
import type { ReportAccessService } from '../../reports/report-access';
import type { ReportsService } from '../../reports/reports.service';
import type { RulesService } from '../../rules/rules.service';
import type { InflowConnectionsService } from '../../inflow/connections/connections.service';
import type { InflowSyncsService } from '../../inflow/syncs/syncs.service';
import type { ConnectorsService } from '../../integrations/connectors.service';
import type { OperationsService } from '../../integrations/operations.service';
import type { NamedSecretsService } from '../secrets/named-secrets.service';
import type { PrecheckedFunctionReport } from '../../functions/publish';
import type { ApplyState } from './apply-state';

/** The services the appliers call (their `*InTx` helpers only, never a method that opens its own transaction). */
export interface ApplyServices {
  tables: TablesService;
  /** Rows of config-data tables: written through the one row path (every invariant runs), the access of the person or key creator resolved inside the transaction. */
  rowWriter: RowWriter;
  catalog: TableCatalog;
  access: AccessService;
  views: ViewsService;
  grants: GrantsService;
  roles: RolesService;
  attributes: AttributesService;
  workspaces: WorkspacesService;
  columnRename: ColumnRenameService;
  forms: FormsService;
  functions: FunctionsService;
  rules: RulesService;
  reports: ReportsService;
  reportAccess: ReportAccessService;
  workflows: WorkflowsService;
  publish: PublishService;
  bindings: BindingsService;
  workflowAccess: WorkflowAccessService;
  invokers: InvokersService;
  samples: WorkflowSamplesService;
  connectors: ConnectorsService;
  operations: OperationsService;
  inflowConnections: InflowConnectionsService;
  inflowSyncs: InflowSyncsService;
  namedSecrets: NamedSecretsService;
}

/**
 * What an applier gets: the apply's own transaction (a `withDdl` one: it runs as `wb_ddl`, and a helper that writes metadata switches to
 * `wb_app` itself, or the applier wraps it), the attribution context (`configWriteContext`: it names who the writes belong to and must not
 * open a transaction), the state of the pass and the services.
 */
export interface ApplyEnv {
  tx: Transaction<DB>;
  ctx: TenantContext;
  st: ApplyState;
  svc: ApplyServices;
  /** The test reports of the functions this apply adds or changes, by function key, made BEFORE the transaction (the sandbox never runs inside it). */
  prechecks: ReadonlyMap<string, PrecheckedFunctionReport>;
  /** The ids (`kind:key`) of the objects the apply adds or changes by the package's own files (not a workflow it only republishes for new pins). */
  edited: ReadonlySet<string>;
  /** The apply is made by an API key: nothing in it may grant (the plan refuses that), and there is no person whose rights a gate would read. */
  key: boolean;
  /** The user who approved the apply (a second person, checked in the transaction): the publisher of rules, so rules keep their four eyes (the draft is saved as the caller). */
  approver: string;
  /** What an audit entry of an applier names beside its own data: the deployment, the key, the calling admin (ids only). */
  via: { deploymentId: string; apiKeyId?: string; callerUserId?: string };
}

/** Applies the changes of one kind. `unsupported` runs BEFORE the transaction: a change it names makes the whole apply refuse with nothing written. */
export interface KindApplier {
  kind: ObjectKind;
  /** The reason (a code, never a value) this change cannot be applied by this slice; undefined when it can. */
  unsupported?(change: Change, model: { current: PackageModel; desired: PackageModel }): string | undefined;
  apply(change: Change, env: ApplyEnv): Promise<void>;
}
