// Internal leaf module: the filter operator names and the shared op lists (02 §5 query/filters.ts). They live here,
// with no runtime imports, so that the column type descriptors (column-types/builtins.ts) can use them and
// query/filters.ts can build FILTER_OPS from the registry without an import cycle. query/filters.ts re-exports them.

export const FILTER_OP_LIST = [
  'contains', 'not_contains', 'eq', 'neq', 'starts', 'ends', 'is_empty', 'is_not_empty',
  'gt', 'gte', 'lt', 'lte', 'between', 'in', 'not_in', 'has_any', 'has_all', 'has_none', 'is_true', 'is_false',
] as const;
export type FilterOp = (typeof FILTER_OP_LIST)[number];

export const TEXT_OPS = ['contains', 'not_contains', 'eq', 'neq', 'starts', 'ends', 'is_empty', 'is_not_empty', 'in', 'not_in'] as const satisfies readonly FilterOp[];
export const RANGE_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'is_not_empty'] as const satisfies readonly FilterOp[];
export const LIST_OPS = ['in', 'not_in', 'is_empty', 'is_not_empty'] as const satisfies readonly FilterOp[];
