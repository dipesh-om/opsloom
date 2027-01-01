import { createHash, createHmac } from 'node:crypto';
import type { CellValue } from '@wb/types';
import { canonicalJson } from '../../../common/canonical-json';

/** `rowHash` keyed with a server-held secret, for a record that carries a short identifier: equal for equal input, unguessable without the key. */
export function keyedRowHash(values: Record<string, CellValue>, key: Buffer): string {
  return createHmac('sha256', key).update(canonicalJson(values)).digest('hex');
}

/** sha256 hex of the canonical JSON of the mapped values (stored as `_row_hash`; equal hash → `rows_unchanged`). */
export function rowHash(values: Record<string, CellValue>): string {
  return createHash('sha256').update(canonicalJson(values)).digest('hex');
}
