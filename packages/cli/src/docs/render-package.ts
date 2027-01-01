import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FormDoc, FunctionDoc, PackageDocModel, ReportDoc, RuleDoc, TestCaseDoc, WorkflowDoc } from './package-model.ts';

// Turns a package model into MDX pages for the docs site. Pure and deterministic: the same model gives the same bytes. Every word on
// a page comes from the package or from the fixed headings below; an empty kind or an empty workflow gets an empty-state sentence.

/** Text that goes into MDX prose or a table cell: braces and angle brackets are escaped, a newline becomes a space, a pipe is escaped. */
export const esc = (s: unknown): string =>
  String(s ?? '')
    .replace(/[{}<>|\\]/g, (c) => ({ '{': '&#123;', '}': '&#125;', '<': '&lt;', '>': '&gt;', '|': '&#124;', '\\': '&#92;' })[c]!)
    .replace(/\s*\n\s*/g, ' ');

/** Inline code that is safe in a table cell: backticks removed, pipe escaped. */
const code = (v: unknown): string => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return `\`${(s ?? '').replace(/`/g, "'").replace(/\|/g, '\\|').replace(/\n/g, ' ')}\``;
};
const json = (v: unknown): string => JSON.stringify(v, null, 2) ?? 'null';
const fence = (lang: string, body: string): string => `\`\`\`${lang}\n${body}\n\`\`\``;
const frontmatter = (title: string, position: number): string => `---\ntitle: ${JSON.stringify(title)}\nsidebar_position: ${position}\n---\n`;
const none = (what: string): string => `_No ${what} in this package._`;

function table(head: string[], rows: string[][]): string {
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

const mermaidId = (key: string): string => `s_${key.replace(/[^A-Za-z0-9_]/g, '_')}`;
const mermaidText = (s: string): string => s.replace(/["\n:;#]/g, ' ').trim() || 'state';

export function stateDiagram(w: WorkflowDoc): string {
  const lines = ['stateDiagram-v2'];
  for (const s of w.states) lines.push(`  state "${mermaidText(s.name)}" as ${mermaidId(s.key)}`);
  for (const s of w.states) {
    if (s.kind === 'initial') lines.push(`  [*] --> ${mermaidId(s.key)}`);
    if (s.kind === 'final') lines.push(`  ${mermaidId(s.key)} --> [*]`);
  }
  for (const t of w.transitions) {
    const from = t.from === null ? '[*]' : mermaidId(t.from);
    lines.push(`  ${from} --> ${mermaidId(t.to)}: ${mermaidText(t.name)}`);
  }
  return lines.join('\n');
}

function workflowPage(w: WorkflowDoc, position: number): string {
  const out = [frontmatter(w.name, position), `# ${esc(w.name)}`, ''];
  out.push(`Key: ${code(w.key)}${w.draftOnly ? ' (no published version)' : ''}`, '');
  if (w.description) out.push(esc(w.description), '');
  if (w.transitions.length === 0 && w.states.length === 0) {
    out.push(none('states or transitions in this workflow'), '');
    return `${out.join('\n')}\n`;
  }
  out.push('## States', '', w.states.length === 0 ? none('states') : table(['State', 'Name', 'Kind'], w.states.map((s) => [code(s.key), esc(s.name), esc(s.kind)])), '');
  out.push('## Diagram', '');
  if (w.transitions.length === 0) out.push(none('transitions in this workflow'), '');
  else out.push(fence('mermaid', stateDiagram(w)), '');
  out.push('## Transitions', '');
  if (w.transitions.length === 0) out.push(none('transitions'), '');
  for (const t of w.transitions) {
    out.push(`### ${esc(t.name)}`, '');
    out.push(`- Key: ${code(t.key)}`);
    out.push(`- From: ${t.from === null ? '_start_' : code(t.from)}, to: ${code(t.to)}`);
    out.push(`- Roles: ${t.roles.length ? t.roles.map(code).join(', ') : t.systemOnly ? '_system only_' : '_none_'}`);
    if (t.condition !== null) out.push(`- Condition: ${code(t.condition)}`);
    if (t.checks.length) out.push(`- Checks: ${t.checks.map((c) => `${code(c.key)} (${esc(c.label)})`).join(', ')}`);
    if (t.effects.length) out.push(`- Effects: ${t.effects.map((e) => `${code(e.key)} (${esc(e.kind)})`).join(', ')}`);
    if (t.forms.length) out.push(`- Form: ${t.forms.map(code).join(', ')}`);
    const flags = [t.automatic ? 'automatic' : '', t.systemOnly ? 'system only' : '', t.fourEyes ? 'four eyes' : '', t.escalateAfterHours != null ? `escalates after ${t.escalateAfterHours} h` : ''].filter(Boolean);
    if (flags.length) out.push(`- Flags: ${flags.join(', ')}`);
    out.push('');
  }
  if (w.timers.length) out.push('## Timers', '', table(['Timer', 'State', 'After (minutes)', 'Action'], w.timers.map((t) => [code(t.key), code(t.state), String(t.afterMinutes), esc(t.action)])), '');
  return `${out.join('\n')}\n`;
}

function testsTable(tests: TestCaseDoc[]): string {
  if (tests.length === 0) return none('test cases');
  return table(['Test', 'Input', 'Expected'], tests.map((t) => [esc(t.name), code(t.asOf ? { asOf: t.asOf, ...(t.input as object) } : t.input), code(t.expect)]));
}

function formsPage(forms: FormDoc[]): string {
  const out = [frontmatter('Forms', 3), '# Forms', ''];
  if (forms.length === 0) out.push(none('forms'));
  for (const f of forms) {
    out.push(`## ${esc(f.name)}`, '', `Key: ${code(f.key)}${f.table ? `, table: ${code(f.table)}` : ''}${f.draftOnly ? ' (no published version)' : ''}`, '');
    if (f.description) out.push(esc(f.description), '');
    const fields = f.sections.flatMap((s) => s.fields.map((x) => [esc(s.title), code(x.key), esc(x.label ?? ''), esc(x.type), x.required ? 'yes' : 'no']));
    out.push(fields.length === 0 ? none('fields in this form') : table(['Section', 'Field', 'Label', 'Type', 'Required'], fields), '');
    if (f.actions.length) out.push('Actions:', '', f.actions.map((a) => `- ${code(a.id)}${a.label ? ` ${esc(a.label)}` : ''}: ${code(a.operation)}`).join('\n'), '');
  }
  return `${out.join('\n')}\n`;
}

function rulesPage(rules: RuleDoc[]): string {
  const out = [frontmatter('Rules', 4), '# Rules', ''];
  if (rules.length === 0) out.push(none('rules'));
  for (const r of rules) {
    out.push(`## ${esc(r.name)}`, '', `Key: ${code(r.key)}, kind: ${esc(r.kind)}${r.draftOnly ? ' (no published version)' : ''}`, '');
    if (r.description) out.push(esc(r.description), '');
    out.push(`Inputs: ${r.inputs.length ? r.inputs.map(code).join(', ') : '_none_'}`, '', fence('json', json(r.body)), '', '### Tests', '', testsTable(r.tests), '');
  }
  return `${out.join('\n')}\n`;
}

const sig = (ps: { name: string; type: string; required: boolean }[]): string => (ps.length ? ps.map((p) => `${p.name}${p.required ? '' : '?'}: ${p.type}`).join(', ') : '');

function functionsPage(fns: FunctionDoc[]): string {
  const out = [frontmatter('Functions', 5), '# Functions', ''];
  if (fns.length === 0) out.push(none('functions'));
  for (const f of fns) {
    out.push(`## ${esc(f.name)}`, '', `Key: ${code(f.key)}${f.draftOnly ? ' (no published version)' : ''}`, '');
    if (f.description) out.push(esc(f.description), '');
    out.push(fence('ts', `${f.key}(${sig(f.inputs)}) => { ${sig(f.outputs)} }`), '', '### Tests', '', testsTable(f.tests), '');
  }
  return `${out.join('\n')}\n`;
}

function reportsPage(reports: ReportDoc[]): string {
  const out = [frontmatter('Reports', 6), '# Reports', ''];
  if (reports.length === 0) out.push(none('reports'));
  for (const r of reports) {
    out.push(`## ${esc(r.name)}`, '', `Key: ${code(r.key)}${r.source ? `, source: ${code(r.source)}` : ''}`, '');
    if (r.description) out.push(esc(r.description), '');
    out.push(`- Dimensions: ${r.dimensions.length ? r.dimensions.map(code).join(', ') : '_none_'}`, `- Measures: ${r.measures.length ? r.measures.map(code).join(', ') : '_none_'}`);
    out.push(`- Refresh: ${r.schedule ? code(r.schedule) : '_not scheduled_'}${r.refreshOnChange ? ', on change' : ''}`);
    out.push(`- Access: ${r.grants.length ? r.grants.map((g) => `${code(g.role)} (${g.actions.join(', ')})`).join(', ') : '_no grants_'}`, '');
  }
  return `${out.join('\n')}\n`;
}

function connectorsPage(m: PackageDocModel): string {
  const out = [frontmatter('Connectors', 7), '# Connectors', ''];
  if (m.connectors.length === 0) out.push(none('connectors'));
  for (const c of m.connectors) {
    out.push(`## ${esc(c.name)}`, '', `Key: ${code(c.key)}, auth: ${esc(c.authType)}`, '');
    if (c.description) out.push(esc(c.description), '');
    out.push(c.operations.length === 0 ? none('operations') : table(['Operation', 'Name', 'Method', 'Path', 'Read only'], c.operations.map((o) => [code(o.key), esc(o.name), esc(o.method), code(o.path), o.readOnly ? 'yes' : 'no'])), '');
  }
  return `${out.join('\n')}\n`;
}

const LEVEL: Record<PackageDocModel['access']['cells'][number]['level'], string> = { hidden: '-', masked: 'masked', read: 'read', edit: 'edit' };

function accessPage(m: PackageDocModel): string {
  const out = [frontmatter('Access matrix', 8), '# Access matrix', '', 'The level each role has on each column (`-` is hidden). Row scopes and state locks are runtime facts and are not shown.', ''];
  if (m.access.cells.length === 0) out.push(none('tables or roles'));
  const tables = [...new Set(m.access.cells.map((c) => c.table))];
  for (const t of tables) {
    const cells = m.access.cells.filter((c) => c.table === t);
    const columns = [...new Set(cells.map((c) => c.column))];
    const level = (col: string, role: string): string => LEVEL[cells.find((c) => c.column === col && c.role === role)?.level ?? 'hidden'];
    out.push(`## ${code(t)}`, '', table(['Column', ...m.access.roles.map(esc)], columns.map((col) => [code(col), ...m.access.roles.map((r) => level(col, r))])), '');
  }
  return `${out.join('\n')}\n`;
}

function schedulesPage(m: PackageDocModel): string {
  const out = [frontmatter('Schedules', 9), '# Schedules', ''];
  out.push(m.schedules.length === 0 ? none('schedules') : table(['Kind', 'Object', 'When'], m.schedules.map((s) => [esc(s.kind), code(s.ref), code(s.when)])), '');
  return `${out.join('\n')}\n`;
}

function tablesPage(m: PackageDocModel): string {
  const out = [frontmatter('Tables', 2), '# Tables', ''];
  if (m.tables.length === 0) out.push(none('tables'));
  for (const t of m.tables) {
    out.push(`## ${esc(t.name)}`, '', `Key: ${code(t.key)}`, '');
    out.push(t.columns.length === 0 ? none('columns') : table(['Column', 'Label', 'Type', 'Required', 'Unique', 'Links to'], t.columns.map((c) => [code(c.key), esc(c.label), esc(c.type), c.required ? 'yes' : 'no', c.unique ? 'yes' : 'no', c.link ? code(c.link) : ''])), '');
  }
  return `${out.join('\n')}\n`;
}

function indexPage(m: PackageDocModel): string {
  const out = [frontmatter(m.name, 1), `# ${esc(m.name)}`, ''];
  if (m.description) out.push(esc(m.description), '');
  out.push(
    table(['Kind', 'Count'], [
      ['Tables', String(m.tables.length)],
      ['Workflows', String(m.workflows.length)],
      ['Forms', String(m.forms.length)],
      ['Rules', String(m.rules.length)],
      ['Functions', String(m.functions.length)],
      ['Reports', String(m.reports.length)],
      ['Connectors', String(m.connectors.length)],
      ['Schedules', String(m.schedules.length)],
    ]),
    '',
  );
  return `${out.join('\n')}\n`;
}

/** Writes the pages under `outDir` and returns their paths, sorted. */
export function renderPackage(m: PackageDocModel, outDir: string): string[] {
  const pages: Record<string, string> = {
    'index.mdx': indexPage(m),
    'tables.mdx': tablesPage(m),
    'forms.mdx': formsPage(m.forms),
    'rules.mdx': rulesPage(m.rules),
    'functions.mdx': functionsPage(m.functions),
    'reports.mdx': reportsPage(m.reports),
    'connectors.mdx': connectorsPage(m),
    'access.mdx': accessPage(m),
    'schedules.mdx': schedulesPage(m),
    'workflows/_category_.json': `${JSON.stringify({ label: 'Workflows', position: 10 }, null, 2)}\n`,
  };
  m.workflows.forEach((w, i) => (pages[`workflows/${w.key}.mdx`] = workflowPage(w, i + 1)));
  const written: string[] = [];
  for (const [rel, text] of Object.entries(pages).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const p = join(outDir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
    written.push(p);
  }
  return written;
}
