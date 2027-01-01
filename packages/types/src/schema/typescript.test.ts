import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { toTypeScript } from '../index.ts';
import { linkRefSchema } from './from-columns.ts';
import { n, s } from './test-helpers.ts';

describe('[types] toTypeScript', () => {
  test('object root becomes an interface with optional and nullable members', () => {
    assert.equal(toTypeScript(s('object', { properties: {
      name: s('text'), amount: n(s('currency')), status: n(s('select', { 'x-wb-options': ['a', 'b'], enum: ['a', 'b', null] })), tags: s('multi_select', { 'x-wb-options': ['x'] }) }, required: ['name'] }), 'VendorRow'),
`export interface VendorRow {
  name: string;
  /** @wbType currency */
  amount?: number | null;
  status?: "a" | "b" | null;
  tags?: Array<"x">;
}
`);
  });
  test('non-object roots become type aliases', () => {
    assert.equal(toTypeScript(s('list', { items: s('number') }), 'Scores'), 'export type Scores = Array<number>;\n');
    assert.equal(toTypeScript(s('file'), 'Files'), 'export type Files = Array<{ path: string; name: string; size: number; mime: string }>;\n');
  });
  test('nested objects and lists are indented', () => {
    assert.equal(toTypeScript(s('object', { properties: { lines: s('list', { items: s('object', { properties: { qty: s('number') }, required: ['qty'] }) }) }, required: ['lines'] }), 'Order'),
`export interface Order {
  lines: Array<{
    qty: number;
  }>;
}
`);
  });
  test('awkward keys and option values are quoted', () => {
    const out = toTypeScript(s('object', { properties: { 'first-name': s('text'), '2fa': s('boolean'), kind: s('select', { 'x-wb-options': ['say "hi"', 'a\\b', 'line\nbreak', 'ünï'] }) } }), 'Rec');
    assert.match(out, /  "first-name"\?: string;/); assert.match(out, /  "2fa"\?: boolean;/);
    assert.match(out, /kind\?: "say \\"hi\\"" \| "a\\\\b" \| "line\\nbreak" \| "ünï";/);
  });
  test('escapes */ in JSDoc', () => {
    const out = toTypeScript(s('object', { properties: { x: s('text', { description: 'ends */ here\nnext' }) } }), 'D');
    assert.match(out, /\/\*\* ends \*\\\/ here next \*\//); assert.equal(out.split('*/').length - 1, 1);
  });
  test('link and date carry their wb type in JSDoc', () => assert.match(toTypeScript(s('object', { properties: { v: s('link', { 'x-wb-table': 'T1' }) } }), 'L'), /\/\*\* @wbType link<T1> \*\/\n  v\?: string;/));
  test('a link read shape (LinkRef) renders as the object, not string, keeping the @wbType JSDoc', () => {
    const ref = linkRefSchema({ type: 'string', 'x-wb-type': 'link', format: 'uuid', 'x-wb-table': 'T1' });
    assert.equal(toTypeScript(s('object', { properties: { vendor: ref }, required: ['vendor'] }), 'Row'),
`export interface Row {
  /** @wbType link<T1> */
  vendor: {
    id: string;
    title: string | null;
  };
}
`);
  });
  test('invalid names throw', () => { for (const bad of ['row', '1Row', 'Row-Type', '']) assert.throws(() => toTypeScript(s('text'), bad), /invalid_type_name/); });
  test('names that would shadow globals the output uses (Array, Record) throw', () => {
    for (const bad of ['Array', 'Record']) assert.throws(() => toTypeScript(s('list', { items: s('number') }), bad), /invalid_type_name/);
    assert.equal(toTypeScript(s('number'), 'Arrays'), 'export type Arrays = number;\n');
  });

  // Additional coverage beyond the plan's verbatim tests.
  test('select prefers enum over x-wb-options', () => {
    assert.equal(toTypeScript(s('select', { 'x-wb-options': ['a', 'b', 'c'], enum: ['a', 'b'] }), 'Pick'), 'export type Pick = "a" | "b";\n');
  });
  test('select with enum and x-wb-options admits only values in both (as validate)', () => {
    assert.equal(toTypeScript(s('select', { 'x-wb-options': ['a'], enum: ['a', 'b', null] }), 'Pick'), 'export type Pick = "a";\n');
    assert.equal(toTypeScript(s('multi_select', { items: s('select', { 'x-wb-options': ['x'], enum: ['x', 'y'] }) }), 'Tags'), 'export type Tags = Array<"x">;\n');
  });
  test('select without enum or options is string', () => {
    assert.equal(toTypeScript(s('select'), 'Pick'), 'export type Pick = string;\n');
  });
  test('status becomes a union of its enum', () => {
    assert.equal(toTypeScript(s('status', { 'x-wb-workflow': 'W1', enum: ['open', 'done'] }), 'State'), 'export type State = "open" | "done";\n');
  });
  test('status carries its workflow in JSDoc', () => {
    assert.match(toTypeScript(s('object', { properties: { st: s('status', { 'x-wb-workflow': 'W1', enum: ['open'] }) } }), 'S'), /\/\*\* @wbType status<W1> \*\/\n  st\?: "open";/);
  });
  test('multi_select without options is Array<string>', () => {
    assert.equal(toTypeScript(s('multi_select'), 'Tags'), 'export type Tags = Array<string>;\n');
  });
  test('list without items is Array<unknown>', () => {
    assert.equal(toTypeScript(s('list'), 'Anything'), 'export type Anything = Array<unknown>;\n');
  });
  test('object without properties is Record<string, unknown>', () => {
    assert.equal(toTypeScript(s('object'), 'Bag'), 'export type Bag = Record<string, unknown>;\n');
  });
  test('nullable list and object', () => {
    assert.equal(toTypeScript(n(s('list', { items: s('text') })), 'MaybeList'), 'export type MaybeList = Array<string> | null;\n');
    assert.equal(toTypeScript(s('object', { properties: { o: n(s('object', { properties: { a: s('number') }, required: ['a'] })) } }), 'Wrap'),
`export interface Wrap {
  o?: {
    a: number;
  } | null;
}
`);
  });
  test('nullable object root is a type alias', () => {
    assert.equal(toTypeScript(n(s('object', { properties: { a: s('text') }, required: ['a'] })), 'MaybeRec'),
`export type MaybeRec = {
  a: string;
} | null;
`);
  });
  test('title is used when there is no description', () => {
    const out = toTypeScript(s('object', { properties: { a: s('text', { title: 'The A' }), b: s('email', { title: 'T', description: 'D' }) } }), 'T');
    assert.match(out, /\/\*\* The A \*\/\n  a\?: string;/);
    assert.match(out, /\/\*\* D @wbType email \*\/\n  b\?: string;/);
  });
  test('newlines in a title become spaces', () => {
    assert.match(toTypeScript(s('object', { properties: { a: s('text', { title: 'one\ntwo\r\nthree' }) } }), 'T'), /\/\*\* one two three \*\/\n  a\?: string;/);
  });
  test('*/ inside the wb type label is escaped too', () => {
    const out = toTypeScript(s('object', { properties: { v: s('link', { 'x-wb-table': 'a*/b' }) } }), 'L');
    assert.match(out, /\/\*\* @wbType link<a\*\\\/b> \*\//); assert.equal(out.split('*/').length - 1, 1);
  });
  test('U+2028/U+2029 in keys and option values are escaped, never emitted raw', () => {
    const out = toTypeScript(s('object', { properties: { 'a\u2028b': s('select', { 'x-wb-options': ['x\u2029y'] }) } }), 'Sep');
    assert.equal(out, 'export interface Sep {\n  "a\\u2028b"?: "x\\u2029y";\n}\n');
    assert.doesNotMatch(out, /[\u2028\u2029]/);
  });
});
