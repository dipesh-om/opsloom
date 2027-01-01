import type { Binding, ColumnDTO, FunctionVersion, TypeSchema } from '@wb/types';
import { toTypeScript } from '@wb/types';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { PlatformError } from '../../common/errors';
import { ACTOR_SCHEMA, bindingsSchema, SCHEMA_BINDING_SCHEMA } from './bindings-schema';
import { declarationsFor } from './declarations';

// Track L Task 9 (docs/reference/features/functions.md; 02 §3 FunctionsModule).

/** A minimal `ColumnDTO` (only what `fromColumns` reads matters; the rest are the column defaults). */
function col(tableId: string, position: number, c: Pick<ColumnDTO, 'key' | 'type'> & Partial<ColumnDTO>): ColumnDTO {
  return {
    id: `${tableId}-${c.key}`,
    tableId,
    label: c.key,
    position,
    required: false,
    unique: false,
    defaultValue: null,
    options: {},
    rules: {},
    width: null,
    hidden: false,
    isSystem: false,
    linkTableId: null,
    linkOnDelete: null,
    statusWorkflowId: null,
    deletedAt: null,
    indexStatus: 'ready',
    calc: null,
    calcStatus: null,
    calcHiddenOverride: false,
    ...c,
  };
}

/**
 * `purchase_requests`-like table (the plan's fixture): name text required, amount number, approval single_select
 * with options, tags multi_select, vendor link. `bindingsSchema` resolves table keys through `tableColumnsLoader`, which is mocked below (key -> columns), so
 * this is a local fake of that one loader (the real one is `tableColumnsLoader`, covered by the integration specs).
 */
function seed(): void {
  const tables: Record<string, ColumnDTO[]> = {
    vendors: [col('t-vendors', 0, { key: 'name', type: 'text', required: true })],
    purchase_requests: [
      col('t-pr', 0, { key: 'name', type: 'text', required: true }),
      col('t-pr', 1, { key: 'amount', type: 'number' }),
      col('t-pr', 2, {
        key: 'approval',
        type: 'single_select',
        options: {
          choices: [
            { value: 'draft', label: 'Draft' },
            { value: 'review', label: 'Review' },
            { value: 'approved', label: 'Approved' },
          ],
        },
      }),
      col('t-pr', 3, { key: 'tags', type: 'multi_select', options: { choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] } }),
      col('t-pr', 4, { key: 'vendor', type: 'link', linkTableId: 't-vendors' }),
    ],
  };
  fakeTables = tables;
}

/** The fake table store behind the mocked `tableColumnsLoader` (the real one, over `TableCatalog`, is covered by the integration specs). */
let fakeTables: Record<string, ColumnDTO[]> = {};
jest.mock('./table-by-key', () => ({
  tableColumnsLoader: (_catalog: unknown, _workspaceId: string) => async (_tx: unknown, key: string) => {
    const columns = fakeTables[key];
    if (!columns) throw new PlatformError('not_found', 'Not found');
    return columns;
  },
}));
const WS = '00000000-0000-4000-8000-000000000001';

const tx = undefined as never; // the fake loader ignores `tx`

describe('[types] bindingsSchema', () => {
  test('row binding declarations follow column types, options and nullability', async () => {
    seed();
    const s = await bindingsSchema(tx, WS, [{ name: 'row', kind: 'row', table: 'purchase_requests' }], {});
    const out = toTypeScript(s, 'Input');
    expect(out).toContain('name: string;');
    expect(out).toContain('amount: number | null;');
    expect(out).toMatch(/approval: "draft" \| "review" \| "approved" \| null;/);
    // M's real toTypeScript renders a `multi_select` as `Array<…>` (not the plan's illustrative `(…)[]`).
    expect(out).toMatch(/tags: Array<"a" \| "b"> \| null;/);
    expect(out).toContain('vendor: string | null;');
  });

  test('lookup is the row shape or null; query is a list of it', async () => {
    seed();
    const bindings: Binding[] = [
      { name: 'match', kind: 'lookup', table: 'purchase_requests', column: 'id' },
      { name: 'rows', kind: 'query', table: 'purchase_requests' },
    ];
    const s = await bindingsSchema(tx, WS, bindings, {});
    expect(s.properties!.match.type).toEqual(['object', 'null']);
    expect(s.properties!.match.properties!.values.properties).toHaveProperty('amount');
    expect(s.properties!.rows).toMatchObject({ type: 'array', 'x-wb-type': 'list' });
    expect(s.properties!.rows.items!.properties!.values.properties).toHaveProperty('amount');
    // Every binding always resolves to a value, so every property is required (`lookup`'s own value is nullable).
    expect(s.required).toEqual(['match', 'rows']);
  });

  test('actor is ACTOR_SCHEMA; run/form/calls fall back to a generic object without overrides', async () => {
    const bindings: Binding[] = [{ name: 'a', kind: 'actor' }, { name: 'r', kind: 'run' }, { name: 'f', kind: 'form' }, { name: 'c', kind: 'calls' }];
    const s = await bindingsSchema(tx, WS, bindings, {});
    expect(s.properties!.a).toEqual(ACTOR_SCHEMA);
    expect(s.properties!.r).toMatchObject({ 'x-wb-type': 'object', required: ['id', 'runNo', 'state', 'status', 'context'] });
    expect(s.properties!.r.properties!.context).toEqual({ type: 'object', 'x-wb-type': 'object' });
    expect(s.properties!.f).toEqual({ type: 'object', 'x-wb-type': 'object' });
    expect(s.properties!.c).toEqual({ type: 'object', 'x-wb-type': 'object' });
    expect(toTypeScript(s.properties!.f, 'Form')).toContain('Record<string, unknown>');
  });

  test('run/form/calls use the opts overrides when given', async () => {
    const runVariablesSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { total: { type: 'number', 'x-wb-type': 'number' } }, required: ['total'] };
    const formSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { note: { type: 'string', 'x-wb-type': 'text' } }, required: ['note'] };
    const callsSchema: Record<string, TypeSchema> = { lookupVendor: { type: 'boolean', 'x-wb-type': 'boolean' } };
    const bindings: Binding[] = [{ name: 'r', kind: 'run' }, { name: 'f', kind: 'form' }, { name: 'c', kind: 'calls' }];
    const s = await bindingsSchema(tx, WS, bindings, { runVariablesSchema, formSchema, callsSchema });
    expect(s.properties!.r.properties!.context).toEqual(runVariablesSchema);
    expect(s.properties!.f).toEqual(formSchema);
    expect(s.properties!.c).toMatchObject({ properties: callsSchema, required: ['lookupVendor'] });
  });

  test('schema binding is the fixed SCHEMA_BINDING_SCHEMA (a generic object: table keys are not known statically)', async () => {
    const s = await bindingsSchema(tx, WS, [{ name: 'meta', kind: 'schema', tables: ['purchase_requests'] }], {});
    expect(s.properties!.meta).toEqual(SCHEMA_BINDING_SCHEMA);
  });

  test('table required on row bindings in design contexts', async () => {
    await expect(bindingsSchema(tx, WS, [{ name: 'row', kind: 'row' }], {})).rejects.toMatchObject({ code: 'validation_failed' });
  });

  test('an unknown table key is not_found (resolved in the given workspace)', async () => {
    seed();
    await expect(bindingsSchema(tx, WS, [{ name: 'row', kind: 'row', table: 'nope' }], {})).rejects.toMatchObject({ code: 'not_found' });
  });
});

// ---- declarationsFor / tscDiagnostics -------------------------------------------------------------------------

/** Compiles `source` (one in-memory .ts file) under `strict: true`; returns every pre-emit diagnostic's code and message. */
function tscDiagnostics(source: string): { code: number; message: string }[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-fn-decls-'));
  try {
    const file = path.join(dir, 'decl.ts');
    fs.writeFileSync(file, source);
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      types: [],
      lib: ['lib.es2022.d.ts'],
      skipLibCheck: true,
    });
    return ts.getPreEmitDiagnostics(program).map((d) => ({ code: d.code, message: ts.flattenDiagnosticMessageText(d.messageText, '\n') }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function versionWith(inputSchema: TypeSchema, outputSchema: TypeSchema): Pick<FunctionVersion, 'inputSchema' | 'outputSchema'> {
  return { inputSchema, outputSchema };
}

describe('[types] generated function declarations', () => {
  test('GET /types shape: Input/Output interfaces, HELPERS_DTS and the main declaration', async () => {
    seed();
    const s = await bindingsSchema(tx, WS, [{ name: 'row', kind: 'row', table: 'purchase_requests' }], {});
    const outSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { score: { type: 'number', 'x-wb-type': 'number' } }, required: ['score'] };
    const d = declarationsFor(versionWith(s, outSchema));
    expect(d).toContain('export interface Input');
    expect(d).toContain('export interface Output');
    expect(d).toContain('interface Helpers');
    expect(d).toContain('declare function main(input: Input, h: Helpers): Output;');
  });

  test('declarations compile under tsc, and a wrong use is a type error', async () => {
    seed();
    const s = await bindingsSchema(tx, WS, [{ name: 'row', kind: 'row', table: 'purchase_requests' }], {});
    const outSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { score: { type: 'number', 'x-wb-type': 'number' } }, required: ['score'] };
    const d = declarationsFor(versionWith(s, outSchema));

    expect(tscDiagnostics(`${d}const f: typeof main = (i, h) => ({ score: h.math.round(i.row.values.amount ?? 0) });`)).toEqual([]);

    const bad = tscDiagnostics(`${d}const g: typeof main = (i) => ({ score: i.row.values.amount.toUpperCase() });`);
    expect(bad.map((x) => x.code)).toContain(2339);
  });

  test('a minimal empty-object version still compiles', () => {
    const empty: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
    const d = declarationsFor(versionWith(empty, empty));
    expect(tscDiagnostics(`${d}const f: typeof main = (i, h) => ({});`)).toEqual([]);
  });
});
