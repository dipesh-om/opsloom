import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import type { ColumnDTO, ColumnType } from '../columns.ts';
import { fromColumns } from './from-columns.ts';
import type { TypeSchema, WbType } from './model.ts';
import { col, n, s } from './test-helpers.ts';
import { toTypeScript } from './typescript.ts';

// Task 4 (spec §2.9 Tests): every declaration toTypeScript emits must compile under strict tsc, and must type its
// samples: each `valid` expression is assignable to the declaration, each `invalid` one is rejected (it sits under
// `// @ts-expect-error`, so an invalid sample tsc accepts surfaces as TS2578). Other tracks extend CORPUS.

export interface CorpusEntry {
  /** Declaration name (unique across the corpus; all declarations share one decls.ts). */
  name: string;
  schema: TypeSchema;
  /** Single-line TS expressions assignable to the declaration. */
  valid: string[];
  /** Single-line TS expressions the declaration must reject. */
  invalid: string[];
}

/** A TS expression for `value`: JSON, with U+2028/U+2029 escaped so each sample stays on one physical line. */
const lit = (value: unknown): string => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

// ---- AllColumnsRow / AllColumnsWrite: one column per ColumnType (21), the five system columns flagged isSystem.

const ALL_COLUMNS: ColumnDTO[] = ([
  ['text', { key: 'name', required: true }],
  ['long_text', { key: 'notes' }],
  ['email', { key: 'email' }],
  ['url', { key: 'site' }],
  ['phone', { key: 'phone' }],
  ['number', { key: 'qty', rules: { integer: true, min: 0 } }],
  ['currency', { key: 'amount', options: { currency: 'INR', precision: 2 } }],
  ['date', { key: 'due' }],
  ['datetime', { key: 'at' }],
  ['checkbox', { key: 'done' }],
  ['single_select', { key: 'size', options: { choices: [{ value: 's', label: 'S' }, { value: 'm', label: 'M' }] } }],
  ['multi_select', { key: 'tags', options: { choices: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }] } }],
  ['member', { key: 'owner' }],
  ['link', { key: 'customer', linkTableId: 'tbl_customers', linkOnDelete: 'set_null' }],
  ['file', { key: 'files' }],
  ['status', { key: 'stage', statusWorkflowId: 'wf_orders' }],
  ['auto_number', { key: 'row_no', isSystem: true }],
  ['created_at', { key: 'created_at', isSystem: true }],
  ['updated_at', { key: 'updated_at', isSystem: true }],
  ['created_by', { key: 'created_by', isSystem: true }],
  ['updated_by', { key: 'updated_by', isSystem: true }],
] as [ColumnType, Partial<ColumnDTO>][]).map(([type, o], i) => col(type, { ...o, label: o.key ?? type, position: i }));

const FULL_ROW = {
  name: 'Acme', notes: 'multi\nline', email: 'a@b.co', site: 'https://a.b', phone: '+91 98', qty: 3, amount: 12.5,
  due: '2026-09-28', at: '2026-09-28T10:00:00Z', done: true, size: 'm', tags: ['red', 'blue'],
  owner: '018f0000-0000-7000-8000-000000000001', customer: '018f0000-0000-7000-8000-000000000002',
  files: [{ path: 'p/a.pdf', name: 'a.pdf', size: 10, mime: 'application/pdf' }], stage: 'open',
  row_no: 1, created_at: '2026-09-28T10:00:00Z', updated_at: '2026-09-28T10:00:00Z',
  created_by: '018f0000-0000-7000-8000-000000000003', updated_by: '018f0000-0000-7000-8000-000000000003',
};
const EMPTY_ROW = Object.fromEntries(Object.keys(FULL_ROW).map((k) => [k, k === 'name' ? 'Acme' : null]));
const { stage: _stage, row_no: _rowNo, created_at: _ca, updated_at: _ua, created_by: _cb, updated_by: _ub, ...FULL_WRITE } = FULL_ROW;

// Human decision, 2026-09-28: fromColumns(columns, { links: 'ref' }) reads `customer` as a LinkRef, not a uuid string.
const READ_ROW = { ...FULL_ROW, customer: { id: '018f0000-0000-7000-8000-000000000002', title: 'VEN-0001' } };

// ---- Awkward: keys and option values that are not identifiers, and comment text that tries to escape its JSDoc.

const AWKWARD_OPTIONS = ['say "hi"', 'back\\slash', 'new\nline', 'tab\there', 'ünïcødé 日本語 🎉', 'sep\u2028arator', "it's"];
const AWKWARD = s('object', {
  properties: {
    'first-name': s('text', { description: 'Given name */ export type Injected = 1; /* still a comment' }),
    '2fa': s('boolean', { title: 'Two-factor\n*/ enabled' }),
    'café': s('email', { description: 'ends with a star *' }),
    'line\u2028key': s('text'),
    'quote"key': s('number'),
    choice: s('select', { 'x-wb-options': AWKWARD_OPTIONS, description: '/* nested */ */ */' }),
  },
  required: ['first-name', 'choice'],
});

// ---- Scalars: one alias per non-object kind.

const SCALARS: { kind: WbType; extra?: Partial<TypeSchema>; valid: string[]; invalid: string[] }[] = [
  { kind: 'text', valid: ['"a"', '""'], invalid: ['1', 'null'] },
  { kind: 'long_text', valid: ['"a\\nb"'], invalid: ['true'] },
  { kind: 'email', valid: ['"a@b.co"'], invalid: ['1'] },
  { kind: 'url', valid: ['"https://a.b"'], invalid: ['1'] },
  { kind: 'phone', valid: ['"+91"'], invalid: ['91'] },
  { kind: 'date', valid: ['"2026-09-28"'], invalid: ['20260928'] },
  { kind: 'datetime', valid: ['"2026-09-28T10:00:00Z"'], invalid: ['0'] },
  { kind: 'member', valid: ['"u1"'], invalid: ['1'] },
  { kind: 'link', extra: { 'x-wb-table': 'tbl_x' }, valid: ['"r1"'], invalid: ['["r1"]'] },
  { kind: 'select', extra: { 'x-wb-options': ['a', 'b'] }, valid: ['"a"', '"b"'], invalid: ['"c"', '""'] },
  { kind: 'status', extra: { 'x-wb-workflow': 'wf', enum: ['open', 'done'] }, valid: ['"open"'], invalid: ['"closed"'] },
  { kind: 'number', valid: ['1', '-0.5'], invalid: ['"1"'] },
  { kind: 'currency', valid: ['12.5'], invalid: ['"12.5"'] },
  { kind: 'boolean', valid: ['true', 'false'], invalid: ['"true"', '0'] },
  { kind: 'multi_select', extra: { 'x-wb-options': ['x', 'y'] }, valid: ['["x", "y"]', '[]'], invalid: ['["z"]', '"x"'] },
  { kind: 'file', valid: ['[{ path: "p", name: "n", size: 1, mime: "m" }]', '[]'], invalid: ['[{ path: "p" }]', '"p"'] },
  { kind: 'list', extra: { items: s('number') }, valid: ['[1, 2]'], invalid: ['["1"]', '1'] },
];
const pascal = (k: string): string => k.split('_').map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');

export const CORPUS: CorpusEntry[] = [
  {
    name: 'AllColumnsRow',
    schema: fromColumns(ALL_COLUMNS),
    valid: [lit(FULL_ROW), lit(EMPTY_ROW)],
    invalid: [
      lit({ ...FULL_ROW, amount: '12' }),
      lit({ ...FULL_ROW, size: 'xl' }),
      lit({ ...FULL_ROW, tags: ['green'] }),
      lit({ ...FULL_ROW, name: null }),
      lit({ amount: 12 }), // read shape: every key is present
    ],
  },
  {
    name: 'AllColumnsWrite',
    schema: fromColumns(ALL_COLUMNS, { forWrite: true }),
    valid: [lit({ name: 'Acme' }), lit(FULL_WRITE)],
    invalid: [
      lit({ name: 'Acme', stage: 'open' }), // status is engine-written
      lit({ name: 'Acme', row_no: 1 }), // system column
      lit({ notes: 'no name' }), // required column without a default
      lit({ name: 'Acme', unknown_key: 1 }),
    ],
  },
  {
    name: 'AllColumnsRead',
    schema: fromColumns(ALL_COLUMNS, { links: 'ref' }),
    valid: [lit(READ_ROW), lit({ ...EMPTY_ROW, customer: null })],
    invalid: [
      lit({ ...READ_ROW, customer: '018f0000-0000-7000-8000-000000000002' }), // a link id string, not a LinkRef
      lit({ ...READ_ROW, customer: { id: '018f0000-0000-7000-8000-000000000002' } }), // missing title
    ],
  },
  {
    name: 'Order',
    schema: s('object', {
      properties: {
        id: s('text'),
        lines: s('list', { items: s('object', { properties: { qty: s('number'), sku: s('text') }, required: ['qty'] }) }),
      },
      required: ['lines'],
    }),
    valid: ['{ lines: [] }', '{ id: "o1", lines: [{ qty: 1, sku: "a" }, { qty: 2 }] }'],
    invalid: ['{ lines: [{ sku: "a" }] }', '{ lines: [{ qty: "1" }] }', '{ id: "o1" }', '{ lines: { qty: 1 } }'],
  },
  {
    name: 'Awkward',
    schema: AWKWARD,
    valid: [
      ...AWKWARD_OPTIONS.map((o) => lit({ 'first-name': 'Ann', choice: o })),
      lit({ 'first-name': 'Ann', choice: "it's", '2fa': true, 'café': 'a@b.co', 'line\u2028key': 'x', 'quote"key': 1 }),
    ],
    invalid: [
      lit({ 'first-name': 'Ann', choice: 'say hi' }),
      lit({ 'first-name': 'Ann', choice: 'new line' }),
      lit({ 'first-name': 1, choice: "it's" }),
      lit({ 'first-name': 'Ann', choice: "it's", '2fa': 'yes' }),
      lit({ choice: "it's" }),
    ],
  },
  {
    name: 'Nullables',
    schema: s('object', {
      properties: {
        tags: n(s('list', { items: s('text') })),
        addr: n(s('object', { properties: { city: s('text') }, required: ['city'] })),
        pick: n(s('select', { 'x-wb-options': ['a', 'b'] })),
        meta: n(s('object')),
      },
      required: ['tags', 'addr', 'pick', 'meta'],
    }),
    valid: ['{ tags: null, addr: null, pick: null, meta: null }', '{ tags: ["t"], addr: { city: "Pune" }, pick: "a", meta: { any: 1 } }'],
    invalid: ['{ tags: [null], addr: null, pick: null, meta: null }', '{ tags: null, addr: { city: null }, pick: null, meta: null }', '{ tags: null, addr: null, pick: "c", meta: null }', '{ tags: null, addr: null, pick: null }'],
  },
  {
    name: 'NullableRoot',
    schema: n(s('object', { properties: { city: s('text') }, required: ['city'] })),
    valid: ['null', '{ city: "Pune" }'],
    invalid: ['{}', 'undefined'],
  },
  ...SCALARS.map(({ kind, extra, valid, invalid }) => ({ name: `Scalar${pascal(kind)}`, schema: s(kind, extra), valid, invalid })),
  { name: 'ScalarSelectAny', schema: s('select'), valid: ['"anything"'], invalid: ['1'] },
  { name: 'ScalarSelectNone', schema: s('select', { 'x-wb-options': [] }), valid: [], invalid: ['"a"'] },
  { name: 'ScalarListAny', schema: s('list'), valid: ['[1, "a", null]'], invalid: ['1'] },
  { name: 'ScalarNullableMulti', schema: n(s('multi_select', { 'x-wb-options': ['x'] })), valid: ['null', '["x"]'], invalid: ['[null]'] },
];

// ---- Harness.

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wb-types-tsc-'));
}

/** Write decls.ts (every entry's toTypeScript) and usage.ts (its samples) into `dir`; returns both paths. */
function writeCorpus(dir: string, corpus: CorpusEntry[]): string[] {
  const names = corpus.map((e) => e.name);
  assert.equal(new Set(names).size, names.length, 'corpus names must be unique');
  const decls = corpus.map((e) => toTypeScript(e.schema, e.name)).join('\n');
  const usage = [`import type { ${names.join(', ')} } from './decls.ts';`, ''];
  corpus.forEach((e, i) => {
    for (const [j, v] of e.valid.entries()) {
      assert.ok(!/[\n\r\u2028\u2029]/.test(v), `${e.name} valid[${j}] must be one line`);
      usage.push(`export const v${i}_${j}: ${e.name} = ${v};`);
    }
    for (const [j, v] of e.invalid.entries()) {
      assert.ok(!/[\n\r\u2028\u2029]/.test(v), `${e.name} invalid[${j}] must be one line`);
      usage.push('// @ts-expect-error', `export const x${i}_${j}: ${e.name} = ${v};`);
    }
  });
  const files = [path.join(dir, 'decls.ts'), path.join(dir, 'usage.ts')];
  fs.writeFileSync(files[0]!, decls);
  fs.writeFileSync(files[1]!, `${usage.join('\n')}\n`);
  return files;
}

const COMPILER_OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noUnusedLocals: false,
  allowImportingTsExtensions: true, // usage.ts imports './decls.ts' (allowed with noEmit)
  types: [], // no ambient @types: the declarations must stand on the ES lib alone
  lib: ['lib.es2022.d.ts'],
  skipLibCheck: true,
};

/** `file:line TScode message` for every pre-emit diagnostic of `files`. */
function diagnose(files: string[]): string[] {
  const program = ts.createProgram(files, COMPILER_OPTIONS);
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
    if (!d.file || d.start === undefined) return `TS${d.code} ${msg}`;
    const { line } = d.file.getLineAndCharacterOfPosition(d.start);
    return `${path.basename(d.file.fileName)}:${line + 1} TS${d.code} ${msg}`;
  });
}

function compileCorpus(corpus: CorpusEntry[]): string[] {
  const dir = tmpDir();
  try {
    return diagnose(writeCorpus(dir, corpus));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('[types] generated declarations compile under tsc', () => {
  test('every corpus declaration compiles in strict mode and types its samples', () => {
    assert.deepEqual(compileCorpus(CORPUS), []);
  });

  test('AllColumnsRow covers every column type, system columns included', () => {
    const types = new Set(ALL_COLUMNS.map((c) => c.type));
    assert.equal(types.size, 21);
    assert.deepEqual(ALL_COLUMNS.filter((c) => c.isSystem).map((c) => c.type), ['auto_number', 'created_at', 'updated_at', 'created_by', 'updated_by']);
    assert.deepEqual(Object.keys(CORPUS[0]!.schema.properties ?? {}), Object.keys(FULL_ROW));
  });

  test('the harness catches an invalid sample the declaration accepts (TS2578)', () => {
    const diags = compileCorpus([{ name: 'Loose', schema: s('text'), valid: ['"a"'], invalid: ['"actually valid"'] }]);
    assert.equal(diags.length, 1);
    assert.match(diags[0]!, /^usage\.ts:\d+ TS2578 Unused '@ts-expect-error' directive\.$/);
  });

  test('the harness catches a valid sample the declaration rejects', () => {
    const diags = compileCorpus([{ name: 'Strict', schema: s('number'), valid: ['"1"'], invalid: [] }]);
    assert.equal(diags.length, 1);
    assert.match(diags[0]!, /^usage\.ts:\d+ TS2322 /);
  });

  test('the harness catches a malformed declaration', () => {
    const dir = tmpDir();
    try {
      const files = writeCorpus(dir, [{ name: 'Broken', schema: s('text'), valid: ['"a"'], invalid: [] }]);
      fs.writeFileSync(files[0]!, '/** unescaped */ */\nexport type Broken = string;\n');
      assert.ok(diagnose(files).some((d) => d.startsWith('decls.ts:1 ')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
