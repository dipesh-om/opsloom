import { decodeJson, encodeJson } from './base64url.ts';
import type { KeysetCursor, SortSpec } from './filters.ts';
import { encodeSort, encodeSorts } from './serialize.ts';

/** Keyset cursor: base64url JSON {v, id, s} where s is the sort key ("column:dir") the page was read with. */
export function encodeCursor(c: { value: unknown; id: string; sort: SortSpec }): KeysetCursor {
  return encodeJson({ v: c.value ?? null, id: c.id, s: encodeSort(c.sort) });
}

/** Throws Error('invalid_cursor') for a malformed cursor or one issued for another sort. */
export function decodeCursor(c: string, sort: SortSpec): { value: unknown; id: string } {
  let raw: unknown;
  try {
    raw = decodeJson(c);
  } catch {
    throw new Error('invalid_cursor');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('invalid_cursor');
  const { v, id, s } = raw as { v?: unknown; id?: unknown; s?: unknown };
  if (!('v' in raw) || typeof id !== 'string' || id === '' || s !== encodeSort(sort)) throw new Error('invalid_cursor');
  return { value: v, id };
}

/** Cursor of a two- or three-key sort: base64url JSON {v: [v1, v2, v3?], id, s} with s = "k1:asc,k2:desc". */
export function encodeCompoundCursor(c: { values: unknown[]; id: string; sorts: SortSpec[] }): KeysetCursor {
  if (c.values.length !== c.sorts.length) throw new Error('cursor values must match sorts');
  return encodeJson({ v: c.values.map((x) => x ?? null), id: c.id, s: encodeSorts(c.sorts) });
}

/**
 * Throws Error('invalid_cursor') for a malformed cursor, one issued for another sort list (a one-key cursor for a
 * two-key sort and the reverse included), or a `v` that is not an array of exactly `sorts.length` items. The
 * per-column value check (CURSOR_CHECKS) is the server's (keyset.ts).
 */
export function decodeCompoundCursor(c: string, sorts: SortSpec[]): { values: unknown[]; id: string } {
  let raw: unknown;
  try {
    raw = decodeJson(c);
  } catch {
    throw new Error('invalid_cursor');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('invalid_cursor');
  const { v, id, s } = raw as { v?: unknown; id?: unknown; s?: unknown };
  if (typeof id !== 'string' || id === '' || s !== encodeSorts(sorts) || !Array.isArray(v) || v.length !== sorts.length)
    throw new Error('invalid_cursor');
  return { values: v, id };
}
