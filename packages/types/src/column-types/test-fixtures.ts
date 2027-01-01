import type { ColumnDTO } from '../columns.ts';
import { RANGE_OPS } from '../query/filter-ops.ts';
import type { ColumnTypeDescriptor } from './descriptor.ts';

// Test fixture (Rev 7 H10, OCP): a fake column type that is not in ColumnType. A's, B's and M's OCP tests register
// this same descriptor (via the package subpath `@wb/types/column-types/test-fixtures`) and check that every view
// over COLUMN_TYPES sees it without any other code change. Not exported from the package index.

const stars = (v: unknown): string => (typeof v === 'number' ? '★'.repeat(v) : '');

export const RATING: ColumnTypeDescriptor = {
  type: 'rating',
  label: 'Rating',
  kind: 'user',
  storage: { pgType: 'smallint', shape: 'scalar', compare: 'numeric', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true },
  schema: (column: ColumnDTO) => ({
    type: column.required ? 'number' : ['number', 'null'],
    'x-wb-type': 'number',
    minimum: 1,
    maximum: 5,
    multipleOf: 1,
  }),
  filterOps: RANGE_OPS,
  validate: (column, value) => {
    if (value === null || value === undefined) return column.required ? { ok: false, message: 'Required' } : { ok: true, value: null };
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5
      ? { ok: true, value }
      : { ok: false, message: 'Must be 1 to 5 stars' };
  },
  format: (_column, value) => stars(value),
  csv: {
    encode: (_column, value) => stars(value),
    decode: (_column, text) => (text.trim() === '' ? null : [...text.trim()].filter((ch) => ch === '★').length),
  },
  facet: { supported: true, unnest: false, label: 'raw' },
};
