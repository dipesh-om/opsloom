import { accessMatrix, parsePackage } from '@wb/config-format';
import type { AccessLevelName, PackageModel } from '@wb/config-format';
import { readPackageDir } from '../fs-package.ts';
import { CliError } from '../output.ts';

// The documentation model of one workspace package: plain data (JSON-serialisable, keys sorted), built only from the package's own
// files. Nothing here reads a database or the network, and no word is added that the package does not contain.

export interface ColumnDoc {
  key: string;
  label: string;
  type: string;
  required: boolean;
  unique: boolean;
  link: string | null;
  statusWorkflow: string | null;
}
export interface TableDoc {
  key: string;
  name: string;
  columns: ColumnDoc[];
}
export interface TransitionDoc {
  key: string;
  name: string;
  from: string | null;
  to: string;
  roles: string[];
  condition: unknown;
  checks: { key: string; label: string; message: string }[];
  effects: { key: string; kind: string; table: string }[];
  forms: string[];
  automatic: boolean;
  systemOnly: boolean;
  fourEyes: boolean;
  escalateAfterHours: number | null;
}
export interface WorkflowDoc {
  key: string;
  name: string;
  description: string | null;
  draftOnly: boolean;
  states: { key: string; name: string; kind: string }[];
  transitions: TransitionDoc[];
  timers: { key: string; state: string; afterMinutes: number; action: string }[];
}
export interface FormFieldDoc {
  key: string;
  type: string;
  label: string | null;
  required: boolean;
  column: string | null;
}
export interface FormDoc {
  key: string;
  name: string;
  description: string | null;
  table: string | null;
  draftOnly: boolean;
  sections: { id: string; title: string; fields: FormFieldDoc[] }[];
  actions: { id: string; label: string | null; operation: string }[];
}
export interface TestCaseDoc {
  name: string;
  input: unknown;
  expect: unknown;
  asOf?: string;
}
export interface RuleDoc {
  key: string;
  name: string;
  description: string | null;
  kind: string;
  draftOnly: boolean;
  inputs: string[];
  output: unknown;
  body: unknown;
  tests: TestCaseDoc[];
}
export interface FunctionDoc {
  key: string;
  name: string;
  description: string | null;
  draftOnly: boolean;
  inputs: { name: string; type: string; required: boolean }[];
  outputs: { name: string; type: string; required: boolean }[];
  tests: TestCaseDoc[];
}
export interface ReportDoc {
  key: string;
  name: string;
  description: string | null;
  source: string | null;
  dimensions: string[];
  measures: string[];
  schedule: string | null;
  refreshOnChange: boolean;
  grants: { role: string; actions: string[] }[];
}
export interface ConnectorDoc {
  key: string;
  name: string;
  description: string | null;
  authType: string;
  operations: { key: string; name: string; method: string; path: string; readOnly: boolean }[];
}
export interface AccessCell {
  table: string;
  column: string;
  role: string;
  level: AccessLevelName;
}
export interface ScheduleDoc {
  kind: 'report' | 'workflow timer' | 'workflow invoker' | 'inflow' | 'environment';
  ref: string;
  when: string;
}

export interface PackageDocModel {
  name: string;
  description: string | null;
  tables: TableDoc[];
  workflows: WorkflowDoc[];
  forms: FormDoc[];
  rules: RuleDoc[];
  functions: FunctionDoc[];
  reports: ReportDoc[];
  connectors: ConnectorDoc[];
  access: { roles: string[]; cells: AccessCell[] };
  schedules: ScheduleDoc[];
}

const byKey = <T extends { key: string }>(a: T, b: T): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The properties of a TypeSchema as `{name, type, required}` (a schema without properties has none). */
function props(schema: unknown): { name: string; type: string; required: boolean }[] {
  if (!isObj(schema) || !isObj(schema.properties)) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []);
  return Object.entries(schema.properties)
    .map(([name, p]) => ({ name, type: (isObj(p) ? str(p['x-wb-type']) ?? str(p.type) : null) ?? 'any', required: required.has(name) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export function modelOf(m: PackageModel): PackageDocModel {
  const tables: TableDoc[] = Object.entries(m.tables)
    .map(([key, b]) => ({
      key,
      name: b.table.name,
      columns: [...b.table.columns]
        .sort((x, y) => x.position - y.position)
        .map((c) => ({
          key: c.key,
          label: c.label,
          type: c.type,
          required: c.required === true,
          unique: c.unique === true,
          link: c.link?.table ?? null,
          statusWorkflow: c.statusWorkflow ?? null,
        })),
    }))
    .sort(byKey);

  const workflows: WorkflowDoc[] = Object.entries(m.workflows)
    .map(([key, b]) => ({
      key,
      name: b.workflow.workflow.name,
      description: b.workflow.workflow.description,
      draftOnly: b.workflow.status === 'draft-only',
      states: b.workflow.states.map((s) => ({ key: s.key, name: s.name, kind: s.kind })),
      transitions: Object.values(b.transitions)
        .map((t) => ({
          key: t.key,
          name: t.name,
          from: t.fromStateKey,
          to: t.toStateKey,
          roles: [...t.allowedRoles].sort(),
          condition: t.condition ?? null,
          checks: t.checks.map((c) => ({ key: c.key, label: c.label, message: c.message })),
          effects: t.commitEffects.map((e) => ({ key: e.key, kind: e.kind, table: e.table })),
          forms: t.formKey ? [t.formKey] : [],
          automatic: t.isAutomatic,
          systemOnly: t.systemOnly,
          fourEyes: t.fourEyes != null,
          escalateAfterHours: t.escalateAfterHours,
        }))
        .sort(byKey),
      timers: b.workflow.timers.map((t) => ({ key: t.key, state: t.stateKey, afterMinutes: t.afterMinutes, action: String(t.action) })),
    }))
    .sort(byKey);

  const forms: FormDoc[] = Object.entries(m.forms)
    .map(([key, f]) => ({
      key,
      name: f.name,
      description: f.description ?? null,
      table: f.table ?? null,
      draftOnly: f.status === 'draft-only',
      sections: f.sections.map((s) => ({
        id: s.id,
        title: s.title,
        fields: s.fields.map((x) => ({ key: x.key, type: String(x.type), label: x.label ?? null, required: x.required === true, column: x.column ?? null })),
      })),
      actions: f.actions.map((a) => ({ id: a.id, label: a.label ?? null, operation: a.operation })),
    }))
    .sort(byKey);

  const rules: RuleDoc[] = Object.entries(m.rules)
    .map(([key, b]) => ({
      key,
      name: b.rule.name,
      description: b.rule.description ?? null,
      kind: b.rule.kind,
      draftOnly: b.rule.status === 'draft-only',
      inputs: Object.keys(b.rule.inputs).sort(),
      output: b.rule.output,
      body: b.rule.body,
      tests: b.tests.tests.map((t) => ({ name: t.name, input: t.input, expect: t.expect, ...(t.asOf ? { asOf: t.asOf } : {}) })),
    }))
    .sort(byKey);

  const functions: FunctionDoc[] = Object.entries(m.functions)
    .map(([key, b]) => ({
      key,
      name: b.meta.name,
      description: b.meta.description ?? null,
      draftOnly: b.meta.status === 'draft-only',
      inputs: props(b.meta.inputSchema),
      outputs: props(b.meta.outputSchema),
      tests: b.tests.tests.map((t) => ({ name: t.name, input: t.input, expect: t.expect })),
    }))
    .sort(byKey);

  const reports: ReportDoc[] = Object.entries(m.reports)
    .map(([key, r]) => {
      const def = r.definition as unknown as { source?: { table?: string }; dimensions?: { key: string }[]; measures?: { key: string }[] };
      return {
        key,
        name: r.name,
        description: r.description ?? null,
        source: def.source?.table ?? null,
        dimensions: (def.dimensions ?? []).map((d) => d.key),
        measures: (def.measures ?? []).map((d) => d.key),
        schedule: r.schedule,
        refreshOnChange: r.refreshOnChange,
        grants: (r.access?.grants ?? []).map((g) => ({ role: g.role, actions: [...g.actions] })),
      };
    })
    .sort(byKey);

  const connectors: ConnectorDoc[] = Object.entries(m.connectors)
    .map(([key, b]) => ({
      key,
      name: b.connector.name,
      description: b.connector.description,
      authType: String(b.connector.authType),
      operations: Object.values(b.operations)
        .map((o) => ({ key: o.key, name: o.name, method: String(o.method), path: o.path, readOnly: o.readOnly }))
        .sort(byKey),
    }))
    .sort(byKey);

  const cells: AccessCell[] = [];
  const roles = new Set<string>();
  for (const [k, level] of accessMatrix(m)) {
    const [role = '', table = '', column = ''] = k.split('|');
    roles.add(role);
    cells.push({ table, column, role, level });
  }
  cells.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : a.column < b.column ? -1 : a.column > b.column ? 1 : a.role < b.role ? -1 : 1));

  const schedules: ScheduleDoc[] = [];
  for (const r of reports) if (r.schedule) schedules.push({ kind: 'report', ref: r.key, when: r.schedule });
  for (const [key, b] of Object.entries(m.workflows)) {
    for (const t of b.workflow.timers) schedules.push({ kind: 'workflow timer', ref: `${key}.${t.key}`, when: `${t.afterMinutes} minutes in ${t.stateKey}` });
    for (const i of b.workflow.invokers) if (i.kind === 'schedule') schedules.push({ kind: 'workflow invoker', ref: `${key}.${i.key}`, when: JSON.stringify(i.config) });
  }
  for (const [key, b] of Object.entries(m.inflows)) if (b.sync.trigger === 'schedule' && b.sync.scheduleCron) schedules.push({ kind: 'inflow', ref: key, when: b.sync.scheduleCron });
  for (const [key, e] of Object.entries(m.environments)) for (const s of e.schedules ?? []) schedules.push({ kind: 'environment', ref: `${key}: ${s}`, when: 'runs in this environment' });
  schedules.sort((a, b) => (a.kind + a.ref < b.kind + b.ref ? -1 : 1));

  return { name: m.manifest.name, description: m.manifest.description ?? null, tables, workflows, forms, rules, functions, reports, connectors, access: { roles: [...roles].sort(), cells }, schedules };
}

/** Reads the package in `pkgDir` and returns its documentation model; a package with errors is refused (run `wb lint`). */
export function packageModel(pkgDir: string): PackageDocModel {
  let files;
  try {
    files = readPackageDir(pkgDir);
  } catch {
    throw new CliError(1, 'cannot read the package directory', 'config');
  }
  if (files.size === 0) throw new CliError(1, 'no package files found', 'config');
  const parsed = parsePackage(files);
  const errors = parsed.issues.filter((i) => i.severity === 'error').length;
  if (errors > 0) throw new CliError(1, `the package has ${errors} errors: run wb lint`, 'config');
  return modelOf(parsed.model);
}
