import { Alias, Document, Pair, Scalar, YAMLMap, YAMLSeq, isNode, parseDocument, visit } from 'yaml';

/** Extended by later tasks (schema, layout, reference and lint codes). */
export type IssueCode =
  | 'yaml_syntax'
  /** a path outside the package layout */
  | 'unknown_file'
  /** two paths that differ only in case (forms/Receive_Form.yaml and forms/receive_form.yaml) */
  | 'key_case_collision'
  /** a file that does not match its kind's schema; the path ends `#field.path` */
  | 'schema_invalid'
  /** the `key:` inside a file differs from the name its path gives it */
  | 'key_mismatch'
  /** rows.yaml and rows.csv both present */
  | 'rows_both_formats'
  /** a uuid in a file: files hold keys, never internal ids */
  | 'id_in_file'
  /** a file a complete object needs is absent */
  | 'missing_file'
  /** rows of a table that is not `data: config` */
  | 'rows_not_config'
  /** rows.csv that cannot be read */
  | 'csv_invalid'
  /** a key reference that names nothing in the package */
  | 'unresolved_ref'
  /** a report filter whose operator or value the column's type does not take: the deploy refuses it (`invalid_definition`) */
  | 'invalid_filter'
  /** two items with the same key where keys are unique (rows by row key, columns, states, ...) */
  | 'duplicate_key'
  /** a config-data table above 5,000 rows */
  | 'config_too_many_rows'
  /** a config-data table without a usable row key (no `rowKey`, a row key that is not a column, or a row without it) */
  | 'config_no_row_key'
  /** a config-data table with a personal (masked) column */
  | 'config_personal_column'
  /** a config-data table with a file or photo column */
  | 'config_file_column'
  /** a link from a config-data table to a table that is not config data */
  | 'config_links_operational'
  /** a string in an auth, header or url field (or a high-entropy string, or a known key prefix) that is not a `${NAME}` or `{secret: NAME}` */
  | 'secret_literal'
  /** a string or JavaScript too long or too deeply nested to scan for secrets: reported rather than passed unchecked */
  | 'secret_scan_input_too_large'
  /** a `${...}` whose name is not an UPPER_SNAKE name */
  | 'placeholder_name_invalid'
  /** a rule version pinned by number (warning: version numbers differ per environment) */
  | 'pinned_rule_version'
  /** a workflow, form, function or rule with no published version (`status: draft-only`; warning: the file is a stub) */
  | 'unpublished_object'
  /** the inner effect of a `for_each` that is not `create_row` or `fire_transition` */
  | 'for_each_inner_kind'
  /** a `systemOnly` step with a form, pre-calls or transforms: the deploy refuses it (`system_only_shape`) */
  | 'system_only_shape';

export interface Issue {
  code: IssueCode;
  /** the file path (and, once schemas exist, the field path inside it) */
  path: string;
  message: string;
  severity: 'error' | 'warning';
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Strings other YAML versions (1.1: yes/no/on/off, sexagesimal, octal) or humans would read as non-strings are always quoted. */
const AMBIGUOUS = /^(?:y|n|yes|no|on|off|true|false|null|~|[-+]?[0-9][0-9_.,:]*(?:e[-+]?[0-9]+)?|0[xob][0-9a-f_]+|[-+]?\.(?:inf|nan)|[0-9]{4}-[0-9]{2}-[0-9]{2}.*)$/i;

function scalar(value: string): Scalar<string> {
  const s = new Scalar(value);
  // invisible or line-breaking characters, a leading BOM or space, and kept trailing blank lines (a `|+` block at the end of the file would lose them) are written escaped
  const escaped = /[\r\t\u0085\u2028\u2029\ufeff]/.test(value) || value.startsWith(' ') || value.endsWith('\n\n');
  if (value === '' || AMBIGUOUS.test(value) || escaped) {
    s.type = 'QUOTE_DOUBLE';
  } else if (value.includes('\n')) {
    // a block literal only when it reads back exactly: no line ending in a space, not starting with a blank line
    const safe = !/[ ]\n|[ ]$/.test(value) && !value.startsWith('\n') && !/^\s*$/.test(value);
    s.type = safe ? 'BLOCK_LITERAL' : 'QUOTE_DOUBLE';
  } else {
    s.type = 'PLAIN';
  }
  return s;
}

function node(value: unknown, order: readonly string[], path: string): unknown {
  if (value === null) return new Scalar(null);
  switch (typeof value) {
    case 'string':
      return scalar(value);
    case 'boolean':
      return new Scalar(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`renderYaml: ${path || '<root>'} is not a finite number`);
      return new Scalar(value);
    case 'object': {
      if (Array.isArray(value)) {
        const seq = new YAMLSeq();
        value.forEach((v, i) => seq.items.push(node(v === undefined ? null : v, [], `${path}[${i}]`)));
        seq.flow = value.length === 0 ? true : undefined;
        return seq;
      }
      const proto = Object.getPrototypeOf(value);
      // a plain object of any realm (`structuredClone` under a test runner's vm context makes one of another realm): its prototype is `Object.prototype` of its realm, whose own prototype is null
      if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new TypeError(`renderYaml: ${path || '<root>'} is not a plain object`);
      const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
      const rank = new Map(order.map((k, i) => [k, i]));
      entries.sort(([a], [b]) => {
        const ra = rank.get(a);
        const rb = rank.get(b);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined) return -1;
        if (rb !== undefined) return 1;
        return cmp(a, b);
      });
      const map = new YAMLMap();
      for (const [k, v] of entries) map.items.push(new Pair(scalar(k), node(v, [], path ? `${path}.${k}` : k)));
      map.flow = entries.length === 0 ? true : undefined;
      return map;
    }
    default:
      throw new TypeError(`renderYaml: ${path || '<root>'} is a ${typeof value}, not a JSON value`);
  }
}

/**
 * The canonical text of a value: the top-level keys in `fieldOrder` first (in that order), every other key alphabetically, nested objects
 * alphabetical, list order kept (callers sort by key first), LF only, one trailing newline, no comments, anchors or aliases.
 */
export function renderYaml(value: unknown, fieldOrder: readonly string[]): string {
  const doc = new Document(node(value, fieldOrder, ''), { aliasDuplicateObjects: false });
  const text = doc.toString({ lineWidth: 0, defaultStringType: 'PLAIN', defaultKeyType: 'PLAIN', indent: 2, indentSeq: true, minContentWidth: 0, singleQuote: false, directives: false });
  // these only occur inside double-quoted scalars (scalar() quotes every string holding one); YAML's writer leaves them raw
  const escaped = text.replace(/[\u0085\u2028\u2029\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return escaped.replace(/\n*$/, '\n');
}

/** Parses one file. A syntax error, a duplicate key, an anchor, an alias or an explicit tag is a `yaml_syntax` issue and the value is `undefined`. */
export function parseYaml(text: string, path: string): { value: unknown; issues: Issue[] } {
  const issue = (message: string): Issue => ({ code: 'yaml_syntax', path, message, severity: 'error' });
  const doc = parseDocument(text, { uniqueKeys: true, merge: false, prettyErrors: false });
  const issues: Issue[] = doc.errors.map((e) => issue(e.message.split('\n')[0] ?? 'invalid YAML'));
  if (issues.length === 0) {
    // the canonical form has none of these, and an explicit tag could produce a value that is not plain JSON
    visit(doc, (_key, n) => {
      if (n instanceof Alias) issues.push(issue('aliases are not allowed'));
      else if (isNode(n) && 'anchor' in n && n.anchor) issues.push(issue('anchors are not allowed'));
      else if (isNode(n) && n.tag) issues.push(issue(`explicit tag ${n.tag} is not allowed`));
    });
  }
  if (issues.length > 0) return { value: undefined, issues: issues.slice(0, 1) };
  return { value: doc.toJS({ maxAliasCount: 0 }) ?? null, issues };
}

/** Items sorted by `key` in code-point order (the canonical list order); the input is not changed. */
export function sortByKey<T extends { key: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => cmp(a.key, b.key));
}
