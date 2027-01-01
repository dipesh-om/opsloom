import { buildRefGraph, withoutDraftOnly, lintPackage, objectId, parsePackage, renderPackage, type PackageFiles, type PackageModel } from '@wb/config-format';
import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { raiseConfigIdleTimeout } from '../../../db/idle-timeout';
import type { DB } from '../../../db/schema.generated';
import { GraphRepo } from '../../engine/engine.service';
import { gateFiles, loadLive, refusal, type Omitted } from './export-common';
import { exportIntegrations } from './export-integrations';
import { exportLogic } from './export-logic';
import { exportReports } from './export-reports';
import { snapshotReader, type RowsReader } from './export-rows';
import { exportTables } from './export-tables';
import { exportWorkflows } from './export-workflows';
import { exportWorkspace } from './export-workspace';
import { IdKeys } from './id-keys';
import { journalSince } from '../rename-journal';

/** The `minPlatformVersion` of an exported package: the format's first version (the platform has no version number of its own yet). */
const MIN_PLATFORM_VERSION = '1.0.0';

/**
 * The whole workspace configuration as a package model (config as code, spec section 3): exporter A (workspace, roles, attributes, tables,
 * access, views, config rows) and exporter B (workflows, forms, functions, rules, reports, connectors, inflows), read in one tenant read
 * transaction so every part answers from the same snapshot. Ids never leave; secrets leave as names.
 */
@Injectable()
export class ConfigExportService {
  constructor(
    private readonly db: DbService,
    private readonly graph: GraphRepo,
  ) {}

  async exportModel(ctx: TenantContext): Promise<PackageModel> {
    // one snapshot (repeatable read): the parts are read by many queries and must describe the same moment
    return (await this.exportWithOmitted(ctx)).model;
  }

  /** The exportable state and, next to it, what the export leaves out and why (see `exportStateInTx`). One snapshot, like `exportModel`. */
  exportWithOmitted(ctx: TenantContext, before?: (tx: Transaction<DB>) => Promise<void>, opts: ExportOptions = {}): Promise<ExportState> {
    // `before` runs first in the same snapshot (the route's auth gate). The metadata is the snapshot's; the config rows are read in a
    // read-committed transaction so the schema-version guard works and compares the current version with the snapshot's (see `RowsReader`).
    return this.db.withTenantRead(
      ctx,
      async (tx) => {
        // the snapshot connection waits while the config rows are read on other connections, so the pool's idle-in-transaction limit applies to it (see idle-timeout.ts)
        await raiseConfigIdleTimeout(tx);
        await before?.(tx);
        return this.exportStateInTx(tx, ctx, snapshotReader(this.db, tx, ctx), opts);
      },
      { snapshot: true },
    );
  }

  /**
   * The same as `exportModel`, inside a transaction the caller owns (the apply step exports the current state to diff against). The model is
   * the EXPORTABLE state: what the package format can hold. Everything else that exists in the workspace is in `omitted`, so the apply
   * step does not read "absent from the model" as "absent from the workspace" (it would plan a create that hits the key of the object
   * that is there). Omitted: objects with no published version, a report with no key form, an archived object nothing refers to, a sync
   * on an archived table, a connection no sync uses, and whatever refers to an omitted object.
   */
  async exportModelInTx(tx: Transaction<DB>, ctx: TenantContext): Promise<PackageModel> {
    return (await this.exportStateInTx(tx, ctx)).model;
  }

  async exportStateInTx(tx: Transaction<DB>, ctx: TenantContext, rowsReader?: RowsReader, opts: ExportOptions = {}): Promise<ExportState> {
    const ws = ctx.workspaceId;
    const w = (await sql<{ name: string }>`select name from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0];
    if (!w) throw new PlatformError('not_found', 'Not found');
    const ik = await IdKeys.load(tx, ws);
    const live = await loadLive(tx, ws);

    const workspace = await exportWorkspace(tx, ctx, ik);
    const tables = await exportTables(tx, ctx, ik, rowsReader);
    const drafts = opts.drafts === true;
    const logic = await exportLogic(tx, ws, live, drafts);
    const integrations = await exportIntegrations(tx, ws, ik, live);
    const workflows = await exportWorkflows(tx, ws, ik, live, this.graph, integrations.syncKeys, drafts);
    const reports = await exportReports(tx, ws, ik, live);
    const omitted: Omitted[] = [...logic.omitted, ...workflows.omitted, ...reports.omitted, ...integrations.omitted];

    const model: PackageModel = {
      manifest: { name: w.name, formatVersion: 1, minPlatformVersion: MIN_PLATFORM_VERSION },
      environments: {},
      settings: workspace.settings,
      attributes: workspace.attributes,
      roles: workspace.roles,
      renames: await journalSince(tx, ws),
      tables,
      workflows: workflows.workflows,
      forms: logic.forms,
      functions: logic.functions,
      rules: logic.rules,
      reports: reports.reports,
      connectors: integrations.connectors,
      inflows: integrations.inflows,
      accessTests: {},
    };
    pruneArchived(model, { form: logic.archived.forms, function: logic.archived.functions, rule: logic.archived.rules, workflow: workflows.archived }, omitted);
    if (drafts) dropReferrersOfStubs(model, omitted);
    dropDangling(model, omitted);
    const inflowIds = new Map([...integrations.inflowIds].filter(([key]) => Object.hasOwn(model.inflows, key)));
    return { model: canonical(model), omitted: sortOmitted(omitted), inflowIds };
  }

  async exportFiles(ctx: TenantContext, opts: ExportOptions = {}): Promise<PackageFiles> {
    return renderPackage((await this.exportWithOmitted(ctx, undefined, opts)).model);
  }
}

/**
 * An archived form, function, rule or workflow stays only while something in the package refers to it, so no reference points at an
 * object that is absent and no dead object is carried for nothing. Dropping one can free another (a workflow that called a function), so
 * this repeats until nothing more goes.
 */
function pruneArchived(m: PackageModel, archived: { form: Set<string>; function: Set<string>; rule: Set<string>; workflow: Set<string> }, omitted: Omitted[]): void {
  const bag = { form: m.forms, function: m.functions, rule: m.rules, workflow: m.workflows } as const;
  for (;;) {
    const g = buildRefGraph(m);
    let dropped = false;
    for (const kind of ['form', 'function', 'rule', 'workflow'] as const) {
      for (const key of archived[kind]) {
        if (!(key in bag[kind]) || g.usedBy(objectId(kind, key)).some((from) => from !== objectId(kind, key))) continue;
        delete (bag[kind] as Record<string, unknown>)[key];
        omitted.push({ kind, key, reason: 'archived' });
        dropped = true;
      }
    }
    if (!dropped) return;
  }
}

/**
 * The model exactly as its files read back: lists the renderer sorts (tests, roles, locks, timers, emitters ...) come out in that order, so
 * `diffPackages(model, parse(render(model)))` is empty by construction. The files are then gated: no secret-like value, mask, id or personal
 * data may be in them, and the refusal names paths only.
 */
function canonical(model: PackageModel): PackageModel {
  const files = renderPackage(model);
  gateFiles(files);
  const parsed = parsePackage(files);
  const errors = parsed.issues.filter((i) => i.severity === 'error');
  if (errors.length > 0) throw refusal('the exported files do not read back', 'the workspace', errors.map((i) => `${i.path} (${i.code})`));
  return parsed.model;
}

/**
 * `drafts`: an object with no published version is written as a `status: draft-only` stub instead of being left out (a pull, which should show everything the
 * workspace holds). The state an apply compares against never asks for it: there an unpublished object is `omitted`, so a create cannot hit its key.
 */
export interface ExportOptions {
  drafts?: boolean;
}

/** The exportable model and what was left out of it. */
export interface ExportState {
  model: PackageModel;
  omitted: Omitted[];
  /** inflow key to the ids of its sync and connection, for the inflows of the model (an apply updates them by these). */
  inflowIds: ReadonlyMap<string, { syncId: string; connectionId: string }>;
}

const sortOmitted = (xs: Omitted[]): Omitted[] =>
  [...xs].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

/** The owner of a lint path (`workflows/<key>/...`, `forms/<key>.yaml`, ...): the object that holds the reference. */
const OWNER: { re: RegExp; kind: Omitted['kind'] }[] = [
  { re: /^workflows\/([^/]+)\//, kind: 'workflow' },
  { re: /^forms\/([^/.]+)\.yaml/, kind: 'form' },
  { re: /^functions\/([^/]+)\//, kind: 'function' },
  { re: /^rules\/([^/]+)\//, kind: 'rule' },
  { re: /^reports\/([^/.]+)\.yaml/, kind: 'report' },
];

/**
 * In a pull with stubs, an object that refers to a stub is left out exactly as the apply-side export leaves it out (`depends_on_omitted`): the reference
 * would point at an object with no published version, and the next plan of the pulled files would refuse it. Found on a copy without the stubs, so the
 * set matches what `dropDangling` finds on the state an apply compares against.
 */
function dropReferrersOfStubs(m: PackageModel, omitted: Omitted[]): void {
  const probe = withoutDraftOnly(m);
  const found: Omitted[] = [];
  dropDangling(probe, found);
  const bag = { workflow: m.workflows, form: m.forms, function: m.functions, rule: m.rules, report: m.reports } as Record<string, Record<string, unknown>>;
  for (const o of found) {
    delete bag[o.kind]?.[o.key];
    omitted.push(o);
  }
}

/**
 * An object that refers to one the export left out would not resolve (a workflow check that calls an unpublished function, a form on an
 * omitted workflow). Dropping the reference would change what it does, so the referrer goes too, with the reason `depends_on_omitted`.
 * Repeats until the package has no unresolved reference (dropping one can orphan another).
 */
function dropDangling(m: PackageModel, omitted: Omitted[]): void {
  const bag = { workflow: m.workflows, form: m.forms, function: m.functions, rule: m.rules, report: m.reports } as Record<string, Record<string, unknown>>;
  for (let round = 0; round < 20; round++) {
    const owners = new Map<string, Omitted['kind']>();
    for (const issue of lintPackage(m)) {
      if (issue.code !== 'unresolved_ref') continue;
      for (const o of OWNER) {
        const hit = o.re.exec(issue.path);
        if (hit !== null && hit[1] !== undefined && hit[1] in (bag[o.kind] ?? {})) owners.set(`${o.kind}:${hit[1]}`, o.kind);
      }
    }
    if (owners.size === 0) return;
    for (const [id, kind] of owners) {
      const key = id.slice(kind.length + 1);
      delete bag[kind]![key];
      omitted.push({ kind, key, reason: 'depends_on_omitted' });
    }
  }
}
