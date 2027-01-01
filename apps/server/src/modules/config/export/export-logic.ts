import { draftStub, type FormFile, FunctionBundle, FunctionFile, FunctionTestsFile, RuleBundle, RuleFile, RuleTestsFile } from '@wb/config-format';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { sensitiveIn } from '../../engine/engine.service';
import { fit, refusal, type Live, type Omitted } from './export-common';

type Json = Record<string, unknown>;

/** An archived object is exported only while something kept refers to it (the service prunes the rest), so the exporter says which are archived. */
export interface LogicExport {
  forms: Record<string, FormFile>;
  functions: Record<string, FunctionBundle>;
  rules: Record<string, RuleBundle>;
  archived: { forms: Set<string>; functions: Set<string>; rules: Set<string> };
  /** objects with no published version: left out (never an empty body), unless the export asked for `drafts` and wrote them as `draft-only` stubs */
  omitted: Omitted[];
}

/** A form whose table is archived has no table to read the columns of: the fields keep their keys and labels, but name no column. */
const withoutColumns = (sections: unknown): unknown =>
  Array.isArray(sections)
    ? sections.map((s: { fields?: unknown[] }) => ({ ...s, fields: dropColumn(s.fields ?? []) }))
    : sections;
const dropColumn = (fields: unknown[]): unknown[] =>
  fields.map((f) => {
    const { column: _c, fields: nested, ...rest } = f as { column?: string; fields?: unknown[] };
    return { ...rest, ...(nested !== undefined ? { fields: dropColumn(nested) } : {}) };
  });

const personal = (v: unknown): boolean => sensitiveIn(v, { personal: true }).length > 0;

/**
 * A field's default and help text are dropped when they are an id, an email address or a phone number (a default or a hint is not what the
 * form checks; dropping one only leaves the field blank).
 */
const cleanFields = (fields: unknown[]): unknown[] =>
  fields.map((f) => {
    const o = f as { default?: unknown; help?: unknown; fields?: unknown[] };
    // `serverOnly` is derived by the server on every publish: it is not part of what a package says
    const { default: d, help: h, fields: nested, serverOnly: _derived, ...rest } = o as typeof o & { serverOnly?: unknown };
    return {
      ...rest,
      ...(d !== undefined && !personal(d) ? { default: d } : {}),
      ...(h !== undefined && !personal(h) ? { help: h } : {}),
      ...(nested !== undefined ? { fields: cleanFields(nested) } : {}),
    };
  });
const cleanSections = (sections: unknown): unknown =>
  Array.isArray(sections) ? sections.map((s: { fields?: unknown[] }) => ({ ...s, fields: cleanFields(s.fields ?? []) })) : sections;

/** A test holds the data a function or rule is called with and expects back: an id or personal value in it cannot be dropped without changing the test, so the export refuses. */
function refuseTests(tests: unknown, at: string): void {
  const paths = sensitiveIn(tests, { personal: true }).map((p) => `tests.${p.join('.')}`);
  if (paths.length > 0) throw refusal('an id, an email address or a phone-number-like value (ten or more digits, spaces and dashes allowed) in the tests (use fictional data)', at, paths);
}

/** `rule_versions.effective_from` is a `date`: a string from the driver (its date parser is replaced), a Date from any other. */
const day = (d: unknown): string | null => (d instanceof Date ? d.toISOString().slice(0, 10) : typeof d === 'string' ? d.slice(0, 10) : null);

/**
 * Forms, functions and rules, published versions only. A form takes the published definition; a function its published code, schemas and
 * tests (`function.yaml`, `index.js`, `tests.yaml`); a rule its latest published version and that version's tests. An object that has
 * no published version is left out and listed in `omitted`, or with `drafts` written as a `status: draft-only` stub (header only, empty body) and not listed.
 * `usedBy` is not stored: rendering generates it.
 */
export async function exportLogic(tx: Transaction<DB>, ws: string, live: Live, drafts = false): Promise<LogicExport> {
  const out: LogicExport = { forms: {}, functions: {}, rules: {}, archived: { forms: new Set(), functions: new Set(), rules: new Set() }, omitted: [] };

  const forms = (
    await sql<{ key: string; name: string; description: string | null; table_id: string | null; archived_at: unknown; definition: Json | null }>`
      select f.key, f.name, f.description, f.table_id, f.archived_at, v.definition
        from public.forms f
        left join public.form_versions v on v.workspace_id = f.workspace_id and v.id = f.published_version_id
       where f.workspace_id = ${ws}::uuid order by f.key`.execute(tx)
  ).rows;
  for (const f of forms) {
    const d = f.definition;
    const table = f.table_id === null ? undefined : live.tables.get(f.table_id);
    if (d === null) {
      if (!drafts) out.omitted.push({ kind: 'form', key: f.key, reason: 'unpublished' });
      else {
        out.forms[f.key] = fit<FormFile>('form', draftStub.form({ key: f.key, name: f.name, description: f.description, table: table ?? null }), `form ${f.key}`);
        if (f.archived_at !== null) out.archived.forms.add(f.key);
      }
      continue;
    }
    out.forms[f.key] = fit<FormFile>(
      'form',
      {
        key: f.key,
        name: f.name,
        ...(f.description !== null ? { description: f.description } : {}),
        ...(table !== undefined ? { table } : {}),
        settings: d.settings,
        sections: cleanSections((f.table_id !== null && table === undefined ? withoutColumns(d.sections) : d.sections) ?? []),
        actions: d.actions ?? [],
      },
      `form ${f.key}`,
    );
    if (f.archived_at !== null) out.archived.forms.add(f.key);
  }

  const functions = (
    await sql<{ key: string; name: string; description: string | null; archived_at: unknown; code: string | null; input_schema: Json | null; output_schema: Json | null; tests: unknown[] | null; published: boolean }>`
      select f.key, f.name, f.description, f.archived_at, f.published_version_id is not null and v.id is not null as published, v.code, v.input_schema, v.output_schema, v.tests
        from public.functions f
        left join public.function_versions v on v.workspace_id = f.workspace_id and v.id = f.published_version_id
       where f.workspace_id = ${ws}::uuid order by f.key`.execute(tx)
  ).rows;
  for (const f of functions) {
    if (!f.published) {
      if (!drafts) out.omitted.push({ kind: 'function', key: f.key, reason: 'unpublished' });
      else {
        out.functions[f.key] = draftStub.function({ key: f.key, name: f.name, description: f.description });
        if (f.archived_at !== null) out.archived.functions.add(f.key);
      }
      continue;
    }
    refuseTests(f.tests ?? [], `function ${f.key}`);
    out.functions[f.key] = {
      meta: fit<FunctionFile>(
        'function',
        {
          key: f.key,
          name: f.name,
          ...(f.description !== null ? { description: f.description } : {}),
          inputSchema: f.input_schema,
          outputSchema: f.output_schema,
        },
        `function ${f.key}`,
      ),
      code: f.code ?? '',
      tests: fit<FunctionTestsFile>('function-tests', { tests: f.tests ?? [] }, `function ${f.key} tests`),
    };
    if (f.archived_at !== null) out.archived.functions.add(f.key);
  }

  // the latest published version of each rule: the highest number among the published ones
  const rules = (
    await sql<{
      key: string; name: string; description: string | null; kind: string; archived_at: unknown;
      effective_from: unknown; inputs: Json | null; params: Json | null; output: Json | null; body: unknown; tests: unknown[] | null; has_version: boolean;
    }>`
      select r.key, r.name, r.description, r.kind, r.archived_at, v.effective_from, v.inputs, v.params, v.output, v.body, v.tests, v.id is not null as has_version
        from public.rules r
        left join lateral (
          select * from public.rule_versions x
           where x.workspace_id = r.workspace_id and x.rule_id = r.id and x.status = 'published'
           order by x.version_no desc limit 1
        ) v on true
       where r.workspace_id = ${ws}::uuid order by r.key`.execute(tx)
  ).rows;
  for (const r of rules) {
    if (!r.has_version) {
      if (!drafts) out.omitted.push({ kind: 'rule', key: r.key, reason: 'unpublished' });
      else {
        out.rules[r.key] = draftStub.rule({ key: r.key, name: r.name, description: r.description });
        if (r.archived_at !== null) out.archived.rules.add(r.key);
      }
      continue;
    }
    refuseTests(r.tests ?? [], `rule ${r.key}`);
    const effectiveFrom = day(r.effective_from);
    out.rules[r.key] = {
      rule: fit<RuleFile>(
        'rule',
        {
          key: r.key,
          name: r.name,
          ...(r.description !== null ? { description: r.description } : {}),
          kind: r.kind,
          ...(effectiveFrom !== null ? { effectiveFrom } : {}),
          inputs: r.inputs ?? {},
          params: r.params ?? {},
          output: r.output ?? { type: 'number' },
          body: r.body,
        },
        `rule ${r.key}`,
      ),
      tests: fit<RuleTestsFile>('rule-tests', { tests: r.tests ?? [] }, `rule ${r.key} tests`),
    };
    if (r.archived_at !== null) out.archived.rules.add(r.key);
  }
  return out;
}
