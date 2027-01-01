import { parseYaml } from './canonical.ts';
import type { Issue, IssueCode } from './canonical.ts';
import { parseCsv } from './csv.ts';
import { caseCollisions, locateFile } from './layout.ts';
import type { Located } from './layout.ts';
import type {
  ConnectorBundle, FunctionBundle, InflowBundle, PackageFiles, PackageModel, ParseResult, RuleBundle, TableBundle, WorkflowBundle,
} from './model.ts';
import type { FileKind } from './model.ts';
import { FILE_SCHEMAS } from './schemas/index.ts';

/** No word boundaries: `col_<uuid>`, `x<uuid>` and `<uuid>a` are ids too. */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const MAX_ISSUES_PER_FILE = 20;

/** Everything found under one object folder, before its parts are assembled. */
type Parts = Partial<Record<Located['kind'], unknown>> & { _paths: Partial<Record<Located['kind'], string>> };

function group<T>(map: Map<string, T>, key: string, make: () => T): T {
  let v = map.get(key);
  if (v === undefined) {
    v = make();
    map.set(key, v);
  }
  return v;
}

/** Reads a package from its files. Never throws: every problem is an issue, and objects with problems are left out of the model. */
export function parsePackage(files: PackageFiles): ParseResult {
  const issues: Issue[] = [];
  const add = (code: IssueCode, path: string, message: string): void => void issues.push({ code, path, message, severity: 'error' });

  const model: PackageModel = {
    manifest: { name: '', formatVersion: 1, minPlatformVersion: '' },
    environments: {},
    settings: { modules: [], defaultRoleKeys: [] },
    attributes: [],
    roles: {},
    renames: [],
    tables: {},
    workflows: {},
    forms: {},
    functions: {},
    rules: {},
    reports: {},
    connectors: {},
    inflows: {},
    accessTests: {},
  };

  /** Parses and validates one yaml file; `undefined` when it has problems (already reported). */
  const load = (kind: FileKind, path: string, text: string): any => {
    const parsed = parseYaml(text, path);
    if (parsed.issues.length > 0) {
      issues.push(...parsed.issues);
      return undefined;
    }
    const result = FILE_SCHEMAS[kind].safeParse(parsed.value);
    if (result.success) return result.data;
    for (const i of result.error.issues.slice(0, MAX_ISSUES_PER_FILE)) {
      add('schema_invalid', i.path.length > 0 ? `${path}#${i.path.join('.')}` : path, i.message);
    }
    return undefined;
  };
  const keyOk = (path: string, expected: string, actual: string): boolean => {
    if (actual === expected) return true;
    add('key_mismatch', path, `the file is named ${expected} but says key: ${actual}`);
    return false;
  };

  const tableParts = new Map<string, Parts & { views: Map<string, unknown> }>();
  const workflowParts = new Map<string, Parts & { transitions: Map<string, unknown>; samples: Map<string, unknown> }>();
  const functionParts = new Map<string, Parts>();
  const ruleParts = new Map<string, Parts>();
  const connectorParts = new Map<string, Parts & { operations: Map<string, unknown> }>();
  const inflowParts = new Map<string, Parts>();
  const csvText = new Map<string, string>();
  const csvPath = new Map<string, string>();

  const parts = (map: Map<string, Parts>, key: string): Parts => group(map, key, () => ({ _paths: {} }));
  const withMaps = <T extends Parts>(map: Map<string, T>, key: string, extra: () => Omit<T, keyof Parts>): T => group(map, key, () => ({ _paths: {}, ...extra() }) as T);

  for (const group of caseCollisions(files.keys())) add('key_case_collision', group[0]!, `differs only in case from ${group.slice(1).join(', ')}: they would be one file on a case-insensitive disk`);

  for (const [path, text] of files) {
    if (UUID_RE.test(text)) add('id_in_file', path, 'a uuid: files refer to objects by key, never by internal id');
    const loc = locateFile(path);
    if (loc === null) {
      add('unknown_file', path, 'not a file of the package layout');
      continue;
    }
    const [a = '', b = ''] = loc.keys;
    const k = loc.kind;
    switch (k) {
      case 'manifest': {
        const v = load(k, path, text);
        if (v) model.manifest = v;
        break;
      }
      case 'settings': {
        const v = load(k, path, text);
        if (v) model.settings = v;
        break;
      }
      case 'attributes': {
        const v = load(k, path, text);
        if (v) model.attributes = v.attributes;
        break;
      }
      case 'renames': {
        const v = load(k, path, text);
        if (v) model.renames = v.renames;
        break;
      }
      case 'environment': {
        const v = load(k, path, text);
        if (v && keyOk(path, a, v.key)) model.environments[a] = v;
        break;
      }
      case 'role': {
        const v = load(k, path, text);
        if (v && keyOk(path, a, v.key)) model.roles[a] = v;
        break;
      }
      case 'form': {
        const v = load(k, path, text);
        if (v && keyOk(path, a, v.key)) model.forms[a] = v;
        break;
      }
      case 'report': {
        const v = load(k, path, text);
        if (v && keyOk(path, a, v.key)) model.reports[a] = v;
        break;
      }
      case 'access-test': {
        const v = load(k, path, text);
        if (v && keyOk(path, a, v.key)) model.accessTests[a] = v;
        break;
      }
      case 'table':
      case 'table-access':
      case 'rows': {
        const p = withMaps(tableParts, a, () => ({ views: new Map() }));
        p._paths[k] = path;
        p[k] = load(k, path, text);
        if (k === 'table' && p.table && !keyOk(path, a, (p.table as { key: string }).key)) p.table = undefined;
        break;
      }
      case 'rows-csv':
        csvText.set(a, text);
        csvPath.set(a, path);
        withMaps(tableParts, a, () => ({ views: new Map() }))._paths['rows-csv'] = path;
        break;
      case 'view': {
        const p = withMaps(tableParts, a, () => ({ views: new Map() }));
        const v = load(k, path, text);
        if (v && keyOk(path, b, v.key)) p.views.set(b, v);
        break;
      }
      case 'workflow':
      case 'transition':
      case 'sample': {
        const p = withMaps(workflowParts, a, () => ({ transitions: new Map(), samples: new Map() }));
        const v = load(k, path, text);
        if (k === 'workflow') {
          p._paths.workflow = path;
          if (v && keyOk(path, a, v.workflow.key)) p.workflow = v;
        } else if (v && keyOk(path, b, v.key)) (k === 'transition' ? p.transitions : p.samples).set(b, v);
        break;
      }
      case 'function':
      case 'function-tests':
      case 'function-code': {
        const p = parts(functionParts, a);
        p._paths[k] = path;
        if (k === 'function-code') p[k] = text;
        else {
          const v = load(k, path, text);
          if (k === 'function' && v) {
            if (keyOk(path, a, v.key)) {
              const { usedBy: _generated, ...meta } = v;
              p.function = meta;
            }
          } else p[k] = v;
        }
        break;
      }
      case 'rule':
      case 'rule-tests': {
        const p = parts(ruleParts, a);
        p._paths[k] = path;
        const v = load(k, path, text);
        if (k === 'rule' && v && !keyOk(path, a, v.key)) break;
        p[k] = v;
        break;
      }
      case 'connector':
      case 'operation': {
        const p = withMaps(connectorParts, a, () => ({ operations: new Map() }));
        const v = load(k, path, text);
        if (k === 'connector') {
          p._paths.connector = path;
          if (v && keyOk(path, a, v.key)) p.connector = v;
        } else if (v && keyOk(path, b, v.key)) p.operations.set(b, v);
        break;
      }
      case 'inflow-connection':
      case 'inflow-sync':
      case 'inflow-mapping': {
        const p = parts(inflowParts, a);
        p._paths[k] = path;
        const v = load(k, path, text);
        if (k === 'inflow-sync' && v && !keyOk(path, a, v.key)) break;
        p[k] = v;
        break;
      }
    }
  }

  /** Reports each required file that is absent (its path is built from the folder); true when all are there. */
  const complete = (dir: string, p: Parts, required: [Located['kind'], string][], skip: Located['kind'][] = []): boolean => {
    let ok = true;
    for (const [kind, name] of required) {
      if (p._paths[kind] === undefined && !skip.includes(kind)) {
        add('missing_file', `${dir}/${name}`, `${name} is missing`);
        ok = false;
      }
    }
    return ok;
  };
  /** True when every part that exists in the folder parsed, so the object can be built (problems of the parts were already reported). */
  const built = (p: Parts, kinds: Located['kind'][]): boolean => kinds.every((kind) => p[kind] !== undefined);

  for (const [key, p] of tableParts) {
    const dir = `tables/${key}`;
    const hasYaml = p._paths.rows !== undefined;
    const hasCsv = p._paths['rows-csv'] !== undefined;
    if (hasYaml && hasCsv) add('rows_both_formats', `${dir}/rows.yaml`, 'rows.yaml and rows.csv are both present: keep one');
    if (!complete(dir, p, [['table', 'table.yaml'], ['table-access', 'access.yaml']]) || !built(p, ['table', 'table-access'])) continue;
    const table = (p.table as TableBundle['table']);
    let rows = hasYaml ? (p.rows as TableBundle['rows']) : undefined;
    if (hasYaml && p.rows === undefined) continue;
    if (!hasYaml && hasCsv) {
      const types = new Map(table.columns.map((c) => [c.key, c.type]));
      const r = parseCsv(csvText.get(key)!, types);
      if ('error' in r) {
        add('csv_invalid', csvPath.get(key)!, r.error);
        continue;
      }
      rows = { rows: r.rows };
    }
    if (rows && table.data !== 'config') add('rows_not_config', p._paths.rows ?? p._paths['rows-csv']!, 'rows are only kept for tables marked data: config');
    model.tables[key] = { table, access: p['table-access'] as TableBundle['access'], views: Object.fromEntries(p.views) as TableBundle['views'], ...(rows ? { rows } : {}) };
  }

  for (const [key, p] of workflowParts) {
    if (!complete(`workflows/${key}`, p, [['workflow', 'workflow.yaml']]) || !built(p, ['workflow'])) continue;
    model.workflows[key] = { workflow: p.workflow as WorkflowBundle['workflow'], transitions: Object.fromEntries(p.transitions) as WorkflowBundle['transitions'], samples: Object.fromEntries(p.samples) as WorkflowBundle['samples'] };
  }

  for (const [key, p] of functionParts) {
    if (!complete(`functions/${key}`, p, [['function', 'function.yaml'], ['function-code', 'index.js'], ['function-tests', 'tests.yaml']]) || !built(p, ['function', 'function-code', 'function-tests'])) continue;
    model.functions[key] = { meta: p.function as FunctionBundle['meta'], code: p['function-code'] as string, tests: p['function-tests'] as FunctionBundle['tests'] };
  }

  for (const [key, p] of ruleParts) {
    if (!complete(`rules/${key}`, p, [['rule', 'rule.yaml'], ['rule-tests', 'tests.yaml']]) || !built(p, ['rule', 'rule-tests'])) continue;
    model.rules[key] = { rule: p.rule as RuleBundle['rule'], tests: p['rule-tests'] as RuleBundle['tests'] };
  }

  for (const [key, p] of connectorParts) {
    if (!complete(`connectors/${key}`, p, [['connector', 'connector.yaml']]) || !built(p, ['connector'])) continue;
    model.connectors[key] = { connector: p.connector as ConnectorBundle['connector'], operations: Object.fromEntries(p.operations) as ConnectorBundle['operations'] };
  }

  for (const [key, p] of inflowParts) {
    const kinds: Located['kind'][] = ['inflow-connection', 'inflow-sync', 'inflow-mapping'];
    if (!complete(`inflows/${key}`, p, [['inflow-connection', 'connection.yaml'], ['inflow-sync', 'sync.yaml'], ['inflow-mapping', 'mapping.yaml']]) || !built(p, kinds)) continue;
    model.inflows[key] = { connection: p['inflow-connection'] as InflowBundle['connection'], sync: p['inflow-sync'] as InflowBundle['sync'], mapping: p['inflow-mapping'] as InflowBundle['mapping'] };
  }

  if (!files.has('wb.yaml')) add('missing_file', 'wb.yaml', 'wb.yaml is missing');
  if (!files.has('workspace/settings.yaml')) add('missing_file', 'workspace/settings.yaml', 'workspace/settings.yaml is missing');

  return { model, issues };
}
