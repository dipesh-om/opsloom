import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { columnTypeSchema, fromColumns, linkRefSchema } from './from-columns.ts';
import { TypeSchemaSchema } from './model.ts';
import { col } from './test-helpers.ts';
import { ColumnTypeEnum, type ColumnType } from '../columns.ts';

describe('[types] columnTypeSchema', () => {
  test('maps each column type', () => {
    assert.deepEqual(columnTypeSchema(col('number')), { type: ['number','null'], 'x-wb-type': 'number' });
    assert.deepEqual(columnTypeSchema(col('single_select', { options: { choices: [{ value: 'a', label: 'A' }] } })),
      { type: ['string','null'], 'x-wb-type': 'select', 'x-wb-options': ['a'], enum: ['a', null] });
    assert.equal(columnTypeSchema(col('link', { linkTableId: 'T' }))['x-wb-table'], 'T');
    assert.equal(columnTypeSchema(col('date')).format, 'date');
    assert.equal(columnTypeSchema(col('checkbox'))['x-wb-type'], 'boolean');
  });
  test('required columns are not nullable', () => assert.deepEqual(columnTypeSchema(col('text', { required: true })).type, 'string'));
  test('every one of the 25 column types yields a schema that parses as TypeSchema', () => {
    const types = ColumnTypeEnum.options;
    assert.equal(types.length, 25);
    for (const t of types) assert.equal(TypeSchemaSchema.safeParse(columnTypeSchema(col(t))).success, true, t);
  });
  test('x-wb-type and format per type', () => {
    const wb = (t: ColumnType) => { const s = columnTypeSchema(col(t)); return [s['x-wb-type'], s.format]; };
    assert.deepEqual(wb('text'), ['text', undefined]);
    assert.deepEqual(wb('long_text'), ['long_text', undefined]);
    assert.deepEqual(wb('email'), ['email', 'email']);
    assert.deepEqual(wb('url'), ['url', 'uri']);
    assert.deepEqual(wb('phone'), ['phone', undefined]);
    assert.deepEqual(wb('currency'), ['currency', undefined]);
    assert.deepEqual(wb('datetime'), ['datetime', 'date-time']);
    assert.deepEqual(wb('member'), ['member', 'uuid']);
    assert.deepEqual(wb('link'), ['link', 'uuid']);
    assert.deepEqual(wb('status'), ['status', undefined]);
    assert.deepEqual(wb('auto_number'), ['number', undefined]);
    assert.deepEqual(wb('created_at'), ['datetime', 'date-time']);
    assert.deepEqual(wb('updated_at'), ['datetime', 'date-time']);
    assert.deepEqual(wb('created_by'), ['member', 'uuid']);
    assert.deepEqual(wb('updated_by'), ['member', 'uuid']);
  });
  test('rules become constraints; currency defaults to 2 decimal places', () => {
    assert.deepEqual(columnTypeSchema(col('text', { rules: { minLength: 1, maxLength: 5, pattern: '^[a-z]+$' } })),
      { type: ['string', 'null'], 'x-wb-type': 'text', minLength: 1, maxLength: 5, pattern: '^[a-z]+$' });
    assert.deepEqual(columnTypeSchema(col('number', { rules: { min: 0, max: 9, integer: true } })),
      { type: ['number', 'null'], 'x-wb-type': 'number', minimum: 0, maximum: 9, multipleOf: 1 });
    assert.equal(columnTypeSchema(col('number', { rules: { precision: 3 } })).multipleOf, 0.001);
    assert.equal(columnTypeSchema(col('currency')).multipleOf, 0.01);
    assert.equal(columnTypeSchema(col('currency', { options: { precision: 0 } })).multipleOf, 1);
  });
  test('multi_select, file and status shapes', () => {
    assert.deepEqual(columnTypeSchema(col('multi_select', { options: { choices: [{ value: 'a', label: 'A' }] } })),
      { type: ['array', 'null'], 'x-wb-type': 'multi_select', 'x-wb-options': ['a'],
        items: { type: 'string', 'x-wb-type': 'select', 'x-wb-options': ['a'], enum: ['a'] } });
    const file = columnTypeSchema(col('file'));
    assert.deepEqual(file.type, ['array', 'null']);
    assert.deepEqual(Object.keys(file.items!.properties!), ['path', 'name', 'size', 'mime']);
    assert.equal(columnTypeSchema(col('status', { statusWorkflowId: 'W' }))['x-wb-workflow'], 'W');
  });

  // Human decision, 2026-09-28: link read shape LinkRef {id, title}; writes/bindings/validateCell stay the uuid.
  describe('links option (human decision, 2026-09-28)', () => {
    test('default and explicit "id" are byte-identical to the pre-change id schema', () => {
      const idSchema = { type: ['string', 'null'], 'x-wb-type': 'link', format: 'uuid', 'x-wb-table': 'T' };
      const column = col('link', { linkTableId: 'T' });
      assert.deepEqual(columnTypeSchema(column), idSchema);
      assert.deepEqual(columnTypeSchema(column, { links: 'id' }), idSchema);
      assert.deepEqual(columnTypeSchema(column, {}), idSchema);
    });
    test('"ref" turns a link column into the LinkRef schema, nullable and table matching the id form', () => {
      const withTable = columnTypeSchema(col('link', { linkTableId: 'T' }), { links: 'ref' });
      assert.deepEqual(withTable, {
        type: ['object', 'null'], 'x-wb-type': 'link', 'x-wb-table': 'T',
        properties: {
          id: { type: 'string', 'x-wb-type': 'text', format: 'uuid' },
          title: { type: ['string', 'null'], 'x-wb-type': 'text' },
        },
        required: ['id', 'title'],
      });
      const required = columnTypeSchema(col('link', { required: true }), { links: 'ref' });
      assert.deepEqual(required.type, 'object');
      assert.equal(required['x-wb-table'], undefined);
    });
    test('"ref" leaves every non-link type unaffected', () => {
      for (const t of ['text', 'number', 'member', 'single_select'] as const) {
        assert.deepEqual(columnTypeSchema(col(t), { links: 'ref' }), columnTypeSchema(col(t)));
      }
    });
    test('linkRefSchema transforms an id schema directly', () => {
      assert.deepEqual(linkRefSchema({ type: 'string', 'x-wb-type': 'link', format: 'uuid' }), {
        type: 'object', 'x-wb-type': 'link',
        properties: {
          id: { type: 'string', 'x-wb-type': 'text', format: 'uuid' },
          title: { type: ['string', 'null'], 'x-wb-type': 'text' },
        },
        required: ['id', 'title'],
      });
    });
    test('fromColumns default (no opts) is unchanged: link is the uuid string', () => {
      const s = fromColumns([col('link', { key: 'vendor', linkTableId: 'T' })]);
      assert.deepEqual(s.properties!.vendor, { type: ['string', 'null'], 'x-wb-type': 'link', format: 'uuid', 'x-wb-table': 'T' });
    });
    test('fromColumns({ links: "ref" }) gives link columns the LinkRef shape', () => {
      const s = fromColumns([col('link', { key: 'vendor', linkTableId: 'T' })], { links: 'ref' });
      assert.equal(s.properties!.vendor!['x-wb-type'], 'link');
      assert.deepEqual(Object.keys(s.properties!.vendor!.properties!), ['id', 'title']);
    });
    test('forWrite ignores "ref": a write is always the link id', () => {
      const s = fromColumns([col('link', { key: 'vendor', linkTableId: 'T' })], { forWrite: true, links: 'ref' });
      assert.deepEqual(s.properties!.vendor, { type: ['string', 'null'], 'x-wb-type': 'link', format: 'uuid', 'x-wb-table': 'T' });
    });
  });
});

describe('[types] fromColumns', () => {
  test('object keyed by column key; forWrite drops system and status columns', () => {
    const s = fromColumns([col('text', { key: 'name', required: true }), col('status', { key: 'approval' }), col('auto_number', { key: 'row_no', isSystem: true })], { forWrite: true });
    assert.deepEqual(Object.keys(s.properties!), ['name']); assert.deepEqual(s.required, ['name']); assert.equal(s['x-wb-type'], 'object');
  });
  test('forWrite drops a code_sequence column (the database assigns it); the read shape keeps it', () => {
    const cs = [col('text', { key: 'name' }), col('code_sequence', { key: 'code', options: { pattern: 'AAAA0000' } })];
    assert.deepEqual(Object.keys(fromColumns(cs, { forWrite: true }).properties!), ['name']);
    assert.deepEqual(Object.keys(fromColumns(cs).properties!), ['name', 'code']);
  });
  test('read shape keeps system and status columns, drops deleted ones, and has every key present', () => {
    const s = fromColumns([col('text', { key: 'name' }), col('status', { key: 'approval' }), col('auto_number', { key: 'row_no', isSystem: true }),
      col('text', { key: 'gone', deletedAt: '2026-01-01T00:00:00Z' })]);
    assert.deepEqual(Object.keys(s.properties!), ['name', 'approval', 'row_no']);
    assert.equal(s.additionalProperties, undefined);
    assert.deepEqual(s.required, ['name', 'approval', 'row_no']);
    assert.deepEqual(s.properties!.name!.type, ['string', 'null']); // present but nullable
  });
  test('forWrite forbids unknown keys; a required column with a default is not required on write', () => {
    const s = fromColumns([col('text', { key: 'a', required: true, defaultValue: 'x' }), col('text', { key: 'b', required: true })], { forWrite: true });
    assert.deepEqual(s.required, ['b']);
    assert.equal(s.additionalProperties, false);
  });
});
