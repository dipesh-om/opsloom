import type { FunctionRef, SyncMapping, TypeSchema } from '@wb/types';
import { canonicalJson } from '../../../common/canonical-json';

// Track E Task 14 (review fixes): the pure pieces of the dry run (size caps, redaction, override rules). No I/O.

/** The serialised preview response stays under this many UTF-8 bytes. */
export const RESPONSE_BYTES = 1024 * 1024;
/** A cell (a string anywhere in a value, error or source) is cut to this many characters. */
export const CELL_MAX_CHARS = 4096;
/** A row's `source` is dropped (not cut) once it serialises larger than this. */
const SOURCE_BYTES = 32 * 1024;
/** `recordSchema` over this serialised size is left out. */
export const SCHEMA_BYTES = 128 * 1024;
const MAX_CLIP_DEPTH = 8;
const MAX_CLIP_ITEMS = 100;

export interface ClipState {
  hit: boolean;
}

/** A deep copy with every string cut to `CELL_MAX_CHARS` (marked with `…`), big arrays/objects cut and nesting bounded. */
export function clip(value: unknown, state: ClipState, depth = 0): unknown {
  if (typeof value === 'string') {
    if (value.length <= CELL_MAX_CHARS) return value;
    state.hit = true;
    return `${value.slice(0, CELL_MAX_CHARS)}…`;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_CLIP_DEPTH) {
    state.hit = true;
    return '…';
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CLIP_ITEMS) state.hit = true;
    return value.slice(0, MAX_CLIP_ITEMS).map((v) => clip(v, state, depth + 1));
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_CLIP_ITEMS) state.hit = true;
  return Object.fromEntries(entries.slice(0, MAX_CLIP_ITEMS).map(([k, v]) => [k.length > 200 ? `${k.slice(0, 200)}…` : k, clip(v, state, depth + 1)]));
}

export interface RowShape {
  source: unknown;
  values: Record<string, unknown>;
  errors: Record<string, string>;
  skipped: boolean;
  /** (Task 54) calculated values and check results: counted in the budget, dropped with the row's values */
  calc?: Record<string, unknown>;
  checks?: unknown[];
}

/** Clips every row and fits the serialised total in `budget` bytes: over-budget rows keep only `skipped` (values, errors and source dropped). */
export function fitRows<T extends RowShape>(rows: T[], budget: number): { rows: T[]; truncated: boolean } {
  const state: ClipState = { hit: false };
  let left = budget;
  const out = rows.map((r) => {
    const values = clip(r.values, state) as T['values'];
    const errors = clip(r.errors, state) as T['errors'];
    let source = clip(r.source, state);
    const calc = r.calc === undefined ? undefined : (clip(r.calc, state) as Record<string, unknown>);
    const extra = (): number => (calc === undefined && r.checks === undefined ? 0 : Buffer.byteLength(JSON.stringify([calc, r.checks])));
    let size = Buffer.byteLength(JSON.stringify([source, values, errors]));
    if (size > SOURCE_BYTES) {
      source = { truncated: true };
      state.hit = true;
      size = Buffer.byteLength(JSON.stringify([source, values, errors]));
    }
    size += extra();
    if (size > left) {
      state.hit = true;
      left = 0;
      const dropped = { ...r, source: { truncated: true }, values: {}, errors: {} } as T;
      if (r.calc !== undefined) dropped.calc = {};
      if (r.checks !== undefined) dropped.checks = [];
      return dropped;
    }
    left -= size;
    return (calc === undefined ? { ...r, source, values, errors } : { ...r, source, values, errors, calc }) as T;
  });
  return { rows: out, truncated: state.hit };
}

/** A record with the top-level fields in `heads` replaced by `[hidden]`. */
export function redact(record: unknown, heads: ReadonlySet<string>): unknown {
  if (heads.size === 0 || record === null || typeof record !== 'object' || Array.isArray(record)) return record;
  return Object.fromEntries(Object.entries(record as Record<string, unknown>).map(([k, v]) => [k, heads.has(k) ? '[hidden]' : v]));
}

export function dropProps(schema: TypeSchema, heads: ReadonlySet<string>): TypeSchema {
  if (!schema.properties) return schema;
  const properties = Object.fromEntries(Object.entries(schema.properties).filter(([k]) => !heads.has(k)));
  const out: TypeSchema = { ...schema, properties };
  if (schema.required) out.required = schema.required.filter((k) => !heads.has(k));
  return out;
}

/** The serialised size of a schema in UTF-8 bytes. */
export function schemaBytes(schema: TypeSchema): number {
  return Buffer.byteLength(JSON.stringify(schema));
}

/** The schema, or null when it serialises over `SCHEMA_BYTES`. */
export function capSchema(schema: TypeSchema | null): { schema: TypeSchema | null; truncated: boolean } {
  if (schema === null) return { schema, truncated: false };
  return schemaBytes(schema) > SCHEMA_BYTES ? { schema: null, truncated: true } : { schema, truncated: false };
}

/**
 * Transforms with bindings resolve them as the synthetic inflow actor (full table access), so a preview may only use
 * bindings the saved sync already carries: each transform of `merged` with bindings needs a byte-identical binding list on
 * a saved transform of the same function and version (what was checked at save time). Returns the offending mapping index, or null.
 */
export function unsavedBindingsAt(merged: readonly SyncMapping[], saved: readonly SyncMapping[]): number | null {
  const withBindings = (m: SyncMapping): m is SyncMapping & { transform: FunctionRef } => m.transform !== undefined && 'functionId' in m.transform && m.transform.bindings.length > 0;
  const key = (t: FunctionRef): string => `${t.functionId}\n${t.versionId ?? ''}\n${canonicalJson(t.bindings)}`;
  const known = new Set(saved.filter(withBindings).map((m) => key(m.transform)));
  const i = merged.findIndex((m) => withBindings(m) && !known.has(key(m.transform)));
  return i === -1 ? null : i;
}
