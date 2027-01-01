import { CONFIG_FILE_COLUMN_TYPES, configColumnProblem, type FilterItem, flattenClauses, reportFilterProblem, SYSTEM_COLUMN_KEYS } from '@wb/types';
import type { Issue, IssueCode } from './canonical.ts';
import { rowsPathFor } from './layout.ts';
import type { PackageModel } from './model.ts';
import { buildRefGraph } from './refs.ts';
import { NAME_RE } from './schemas/common.ts';

/** Most rows a config-data table may hold. */
export const CONFIG_MAX_ROWS = 5000;

type Any = any;

const PLACEHOLDER_RE = /\$\{([^}]*)\}/g;

/** Everything wrong with a package that needs no database: broken references, duplicate keys, config-data rules, pinned versions, placeholder names. */
export function lintPackage(m: PackageModel): Issue[] {
  const issues: Issue[] = [];
  const add = (code: IssueCode, path: string, message: string, severity: Issue['severity'] = 'error'): void => void issues.push({ code, path, message, severity });
  const dup = (path: string, what: string, keys: Iterable<string | undefined>): void => {
    const seen = new Set<string>();
    for (const k of keys) {
      if (k === undefined) continue;
      if (seen.has(k)) add('duplicate_key', path, `duplicate ${what} ${JSON.stringify(k)}`);
      seen.add(k);
    }
  };

  /** A `for_each` runs `create_row` or `fire_transition` per item and nothing else (no nested loop, no ledger posting). */
  const forEachInner = (path: string, e: Any): void => {
    const kind = e?.effect?.kind;
    if (e?.kind === 'for_each' && kind !== 'create_row' && kind !== 'fire_transition')
      add('for_each_inner_kind', `${path}.effect.kind`, `the inner effect of a for_each is create_row or fire_transition, not ${JSON.stringify(kind)}`);
  };

  // ---- references ----
  const graph = buildRefGraph(m);
  for (const e of graph.edges) {
    if (!graph.nodes.has(e.to)) add('unresolved_ref', `${e.file}#${e.at.join('.')}`, `${e.to} does not exist (referenced from ${e.from})`);
  }

  // ---- objects with no published version (a stub file; spec section 3) ----
  for (const [k, b] of Object.entries(m.workflows)) if (b.workflow.status === 'draft-only') add('unpublished_object', `workflows/${k}/workflow.yaml`, `workflow ${k} has no published version: its file is a stub`, 'warning');
  for (const [k, f] of Object.entries(m.forms)) if (f.status === 'draft-only') add('unpublished_object', `forms/${k}.yaml`, `form ${k} has no published version: its file is a stub`, 'warning');
  for (const [k, b] of Object.entries(m.functions)) if (b.meta.status === 'draft-only') add('unpublished_object', `functions/${k}/function.yaml`, `function ${k} has no published version: its file is a stub`, 'warning');
  for (const [k, b] of Object.entries(m.rules)) if (b.rule.status === 'draft-only') add('unpublished_object', `rules/${k}/rule.yaml`, `rule ${k} has no published version: its file is a stub`, 'warning');

  // ---- duplicate keys ----
  dup('workspace/attributes.yaml', 'attribute key', m.attributes.map((a) => a.key));
  dup('workspace/settings.yaml', 'module key', m.settings.modules.map((x) => x.key));
  for (const [t, b] of Object.entries(m.tables)) {
    dup(`tables/${t}/table.yaml`, 'column key', b.table.columns.map((c) => c.key));
    dup(`tables/${t}/table.yaml`, 'check key', (b.table.checks ?? []).map((c) => c.key));
    // emitters have no key (they are told apart by position), so there is nothing to compare for them
    dup(`tables/${t}/access.yaml#grants`, 'grant for role', b.access.grants.map((g) => g.role));
    dup(`tables/${t}/access.yaml#columns`, 'column access for', b.access.columns.map((c) => `${c.column}/${c.role}`));
  }
  for (const [w, b] of Object.entries(m.workflows)) {
    const f = `workflows/${w}/workflow.yaml`;
    dup(f, 'state key', b.workflow.states.map((s) => s.key));
    dup(f, 'timer key', b.workflow.timers.map((s) => s.key));
    dup(f, 'invoker key', b.workflow.invokers.map((s) => s.key));
    ((b.workflow as Any).version.startEffects ?? []).forEach((c: Any, i: number) => forEachInner(`${f}#version.startEffects.${i}`, c));
    (b.workflow as Any).bindings.forEach((x: Any, j: number) => (x.startEffects ?? []).forEach((c: Any, i: number) => forEachInner(`${f}#bindings.${j}.startEffects.${i}`, c)));
    for (const [t, tr] of Object.entries(b.transitions)) {
      const p = `workflows/${w}/transitions/${t}.yaml`;
      dup(p, 'check key', tr.checks.map((c: Any) => c.key));
      dup(p, 'pre-call key', tr.preCalls.map((c: Any) => c.key));
      dup(p, 'transform key', tr.transforms.map((c: Any) => c.key));
      dup(p, 'commit effect key', tr.commitEffects.map((c: Any) => c.key));
      // the deploy refuses these with `system_only_shape`
      if (tr.systemOnly) {
        if (tr.formKey) add('system_only_shape', `${p}#formKey`, `A systemOnly transition cannot have a form ('${t}')`);
        if (tr.preCalls.length > 0) add('system_only_shape', `${p}#preCalls`, `A systemOnly transition cannot have pre-calls ('${t}')`);
        if (
          tr.transforms.length > 0
        ) add('system_only_shape', `${p}#transforms`, `A systemOnly transition cannot have transforms ('${t}')`);
      }
      tr.commitEffects.forEach((c: Any, i: number) => forEachInner(`${p}#commitEffects.${i}`, c));
    }
  }
  for (const [k, f] of Object.entries(m.forms)) dup(`forms/${k}.yaml`, 'section id', f.sections.map((s: Any) => s.id));

  // ---- config data (spec §6) ----
  for (const [t, b] of Object.entries(m.tables)) {
    const tbl = b.table as Any;
    const rows = b.rows?.rows ?? [];
    const tablePath = `tables/${t}/table.yaml`;
    // The model does not carry the format the rows were read from; the path is the one `renderPackage` writes (CSV from 31 columns or 201 rows).
    const rowsPath = rowsPathFor(t, tbl.columns.length, rows.length);
    if (tbl.data !== 'config') {
      if (b.rows !== undefined) add('rows_not_config', rowsPath, 'rows are only kept for tables marked data: config');
      continue;
    }
    const rowKey: string | undefined = tbl.rowKey;
    if (rowKey === undefined) add('config_no_row_key', tablePath, 'a config-data table needs a rowKey column');
    else if (!tbl.columns.some((c: Any) => c.key === rowKey)) add('config_no_row_key', `${tablePath}#rowKey`, `rowKey ${rowKey} is not a column of the table`);
    if (rows.length > CONFIG_MAX_ROWS) add('config_too_many_rows', rowsPath, `${rows.length} rows: a config-data table holds at most ${CONFIG_MAX_ROWS}`);
    if (rowKey !== undefined) {
      const seen = new Set<string>();
      rows.forEach((r, i) => {
        const v = r[rowKey];
        if (v === undefined || v === null || v === '') return void add('config_no_row_key', `${rowsPath}#rows.${i}`, `a row has no ${rowKey}`);
        const k = String(v);
        if (seen.has(k)) add('duplicate_key', `${rowsPath}#rows.${i}.${rowKey}`, `duplicate row key ${JSON.stringify(k)}`);
        seen.add(k);
      });
    }
    tbl.columns.forEach((c: Any, i: number) => {
      const at = `${tablePath}#columns.${i}`;
      const problem = configColumnProblem({ type: c.type, masked: c.mask !== undefined }, false);
      if (problem === 'config_personal_column') add(problem, at, `column ${c.key} is personal or masked: not allowed in a config-data table`);
      if (CONFIG_FILE_COLUMN_TYPES.has(c.type)) add('config_file_column', at, `column ${c.key} holds files or photos: not allowed in a config-data table`);
      if (c.link !== undefined) {
        const target = m.tables[c.link.table];
        if (target !== undefined && target.table.data !== 'config') add('config_links_operational', `${at}.link.table`, `column ${c.key} links to ${c.link.table}, which is not config data`);
      }
    });
  }

  // ---- report filters: what the build would refuse (a column that does not resolve is an unresolved_ref above, or refused by the deploy) ----
  const typeOf = (table: string | undefined, column: string): string | undefined => {
    if (table !== undefined && (SYSTEM_COLUMN_KEYS as readonly string[]).includes(column)) return column === 'row_no' ? 'auto_number' : column;
    return m.tables[table ?? '']?.table.columns.find((c) => c.key === column)?.type;
  };
  for (const [k, r] of Object.entries(m.reports)) {
    const def = r.definition;
    const tableOf = new Map<string, string | undefined>([['source', def.source.table]]);
    for (const j of def.joins) if ('from' in j) tableOf.set(j.as, m.tables[tableOf.get(j.from) ?? '']?.table.columns.find((c) => c.key === j.link)?.link?.table);
    const check = (items: readonly FilterItem[] | undefined, at: string): void => {
      for (const { clause, path } of flattenClauses(items ?? [])) {
        const [column, alias] = clause.column.split('.').reverse() as [string, string | undefined];
        const type = alias === 'state' ? `state_${column}` : typeOf(tableOf.get(alias ?? 'source'), column);
        const bad = type === undefined ? null : reportFilterProblem(type, clause);
        if (bad) add('invalid_filter', `reports/${k}.yaml#definition.${at}.${path.join('.any.')}.${bad.at}`, `${clause.column}: ${bad.message}`);
      }
    };
    check(def.filters, 'filters');
    def.measures.forEach((x, i) => check('where' in x ? x.where : undefined, `measures.${i}.where`));
  }

  // ---- pinned rule versions: version numbers differ per environment ----
  const pin = (path: string, v: Any): void => {
    if (v !== null && v !== undefined) add('pinned_rule_version', path, `pin ${v}: rule version numbers differ per environment; leave it null to follow the version in force`, 'warning');
  };
  for (const [t, b] of Object.entries(m.tables)) {
    const tbl = b.table as Any;
    tbl.columns.forEach((c: Any, i: number) => c.calc && pin(`tables/${t}/table.yaml#columns.${i}.calc.pin`, c.calc.pin));
    (tbl.checks ?? []).forEach((c: Any, i: number) => pin(`tables/${t}/table.yaml#checks.${i}.pin`, c.pin));
  }
  for (const [w, b] of Object.entries(m.workflows)) {
    for (const [t, tr] of Object.entries(b.transitions)) tr.transforms.forEach((x: Any, i: number) => x.rule !== undefined && pin(`workflows/${w}/transitions/${t}.yaml#transforms.${i}.pin`, x.pin));
  }
  for (const [k, b] of Object.entries(m.inflows)) b.mapping.mapping.forEach((e: Any, i: number) => e.transform?.rule !== undefined && pin(`inflows/${k}/mapping.yaml#mapping.${i}.transform.pin`, e.transform.pin));

  // ---- `${NAME}` placeholders ----
  const placeholders = (path: string, v: unknown): void => {
    if (typeof v === 'string') {
      for (const x of v.matchAll(PLACEHOLDER_RE)) if (!NAME_RE.test(x[1]!)) add('placeholder_name_invalid', path, `\${${x[1]}} is not a valid placeholder name: use UPPER_SNAKE_CASE letters, digits and _`);
    } else if (Array.isArray(v)) v.forEach((x, i) => placeholders(`${path}.${i}`, x));
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) placeholders(`${path}.${k}`, x);
  };
  const root = (file: string, v: unknown): void => {
    if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) placeholders(`${file}#${k}`, x);
  };
  root('wb.yaml', m.manifest);
  root('workspace/settings.yaml', m.settings);
  root('workspace/attributes.yaml', { attributes: m.attributes });
  for (const [k, x] of Object.entries(m.environments)) root(`environments/${k}.yaml`, x);
  for (const [k, x] of Object.entries(m.roles)) root(`workspace/roles/${k}.yaml`, x);
  for (const [t, b] of Object.entries(m.tables)) {
    root(`tables/${t}/table.yaml`, b.table);
    root(`tables/${t}/access.yaml`, b.access);
    for (const [v, x] of Object.entries(b.views)) root(`tables/${t}/views/${v}.yaml`, x);
    if (b.rows) root(rowsPathFor(t, b.table.columns.length, b.rows.rows.length), b.rows);
  }
  for (const [w, b] of Object.entries(m.workflows)) {
    root(`workflows/${w}/workflow.yaml`, b.workflow);
    for (const [t, x] of Object.entries(b.transitions)) root(`workflows/${w}/transitions/${t}.yaml`, x);
    for (const [s, x] of Object.entries(b.samples)) root(`workflows/${w}/samples/${s}.yaml`, x);
  }
  for (const [k, x] of Object.entries(m.forms)) root(`forms/${k}.yaml`, x);
  for (const [k, b] of Object.entries(m.functions)) {
    root(`functions/${k}/function.yaml`, b.meta);
    root(`functions/${k}/tests.yaml`, b.tests);
  }
  for (const [k, b] of Object.entries(m.rules)) {
    // a code rule's body is source text: `${...}` there is a template literal, not a placeholder
    root(`rules/${k}/rule.yaml`, b.rule.kind === 'code' ? { ...b.rule, body: undefined } : b.rule);
    root(`rules/${k}/tests.yaml`, b.tests);
  }
  for (const [k, x] of Object.entries(m.reports)) root(`reports/${k}.yaml`, x);
  for (const [c, b] of Object.entries(m.connectors)) {
    root(`connectors/${c}/connector.yaml`, b.connector);
    for (const [o, x] of Object.entries(b.operations)) root(`connectors/${c}/operations/${o}.yaml`, x);
  }
  for (const [k, b] of Object.entries(m.inflows)) {
    root(`inflows/${k}/connection.yaml`, b.connection);
    root(`inflows/${k}/sync.yaml`, b.sync);
    root(`inflows/${k}/mapping.yaml`, b.mapping);
  }
  for (const [k, x] of Object.entries(m.accessTests)) root(`tests/access/${k}.yaml`, x);

  return issues;
}
