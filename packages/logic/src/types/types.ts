// Rule types for the static checker (spec §4.4).
import type { ColumnType, RuleType } from '@wb/types';

/** A rule type, `any` (untyped legacy data; fits everything) or `null` (the empty literal; fits everything). */
export type InferredType = RuleType | 'any' | 'null';

/** What the checker knows about the names an expression can read. */
export interface TypeEnv {
  inputs: Record<string, RuleType | 'any'>;
  /** A param's type, or the stored declaration `{type, value}`. */
  params: Record<string, RuleType | { type: RuleType; value?: unknown }>;
  /** The inputs and output of a callee, for the `rule` operator (Task 10). */
  callee?: (key: string, version?: number) => { inputs: Record<string, RuleType | 'any'>; output: RuleType } | null;
}

const TEXT_FAMILY: ReadonlySet<string> = new Set(['text', 'long_text', 'email', 'url', 'phone', 'single_select']);

/** The rule type of a table column type (spec §4.4). */
export function columnRuleType(columnType: ColumnType): RuleType | 'any' {
  const c = columnType as string;
  if (c === 'currency') return 'currency';
  if (c === 'number' || c === 'autonumber' || c === 'auto_number') return 'number';
  if (c === 'date') return 'date';
  if (c === 'datetime' || c === 'created_at' || c === 'updated_at') return 'datetime';
  if (c === 'checkbox') return 'boolean';
  if (TEXT_FAMILY.has(c)) return 'text';
  if (c === 'multi_select') return { list: 'text' };
  return 'any';
}

const isListT = (t: unknown): t is { list: RuleType } => typeof t === 'object' && t !== null && 'list' in t;
const isRecordT = (t: unknown): t is { record: Record<string, RuleType> } => typeof t === 'object' && t !== null && 'record' in t;

/** Can a value of type `from` be used where `to` is wanted? `any` (and the empty literal) fits everything. */
export function isAssignableType(from: InferredType, to: InferredType): boolean {
  if (from === 'any' || to === 'any' || from === 'null') return true;
  if (to === 'null') return false;
  if (typeof from === 'string' || typeof to === 'string') return from === to;
  if (isListT(from) && isListT(to)) return isAssignableType(from.list, to.list);
  if (isRecordT(from) && isRecordT(to)) {
    const keys = Object.keys(to.record);
    return keys.every((k) => Object.prototype.hasOwnProperty.call(from.record, k) && isAssignableType(from.record[k], to.record[k]));
  }
  return false;
}
