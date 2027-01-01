import type { ColumnDTO, ColumnType } from '../columns.ts';
import type { JsonType, TypeSchema, WbType } from './model.ts';

/** Test helper: a ColumnDTO of `type` with neutral defaults (key = type), overridden by `overrides`. */
export function col(type: ColumnType, overrides: Partial<ColumnDTO> = {}): ColumnDTO {
  return {
    id: `col_${overrides.key ?? type}`,
    tableId: 'tbl',
    key: type,
    label: type,
    type,
    position: 0,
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
    ...overrides,
  };
}

/** Test helper: the JSON Schema `type` each `x-wb-type` is stored as. */
export const JSON_TYPE: Record<WbType, JsonType> = {
  text: 'string', long_text: 'string', email: 'string', url: 'string', phone: 'string',
  date: 'string', datetime: 'string', select: 'string', status: 'string', member: 'string', link: 'string',
  number: 'number', currency: 'number',
  boolean: 'boolean',
  multi_select: 'array', file: 'array', list: 'array',
  object: 'object',
};

/** Test helper: a required TypeSchema of kind `t`, extended by `extra`. */
export const s = (t: WbType, extra: Partial<TypeSchema> = {}): TypeSchema => ({ type: JSON_TYPE[t], 'x-wb-type': t, ...extra });

/** Test helper: `x` made nullable (`type` array containing 'null'). */
export const n = (x: TypeSchema): TypeSchema => ({ ...x, type: [x.type as JsonType, 'null'] });
