import { parseJsonPath, readJsonSegments } from '@wb/forms/logic';
import { PlatformError } from '../../../common/errors';

/**
 * The record-path subset Inflow accepts: `$` followed by any number of `.ident`, `[0]` or `["quoted"]` segments (the
 * strict form of the shared JSONPath parser in `@wb/forms/logic`, which also owns the own-property-only reads).
 * Anything else (wildcards, `..`, single quotes, filters) throws `invalid_config`.
 */

const CACHE_LIMIT = 512;
const cache = new Map<string, readonly string[]>();

const bad = (path: unknown, reason: string): PlatformError =>
  new PlatformError('invalid_config', `Unsupported path ${JSON.stringify(path)}: ${reason}`, { path, reason });

export function parsePath(path: string): readonly string[] {
  if (typeof path !== 'string') throw bad(path, 'a path must be a string');
  const hit = cache.get(path);
  if (hit) return hit;
  const segments = parseJsonPath(path, true);
  if (segments === null) throw bad(path, 'expected "$" followed by .name, [0] or ["quoted"] segments');
  const frozen = Object.freeze(segments);
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(path, frozen);
  return frozen;
}

/** The value at `path`, or `undefined` when any segment is absent. Throws `invalid_config` on unsupported syntax. */
export const readPath = (value: unknown, path: string): unknown => readJsonSegments(value, parsePath(path));

/**
 * The records at `recordPath`: an array as is, `[]` for `null`/absent, and any other value wrapped as `[value]` (a
 * single-object response is one record; a primitive becomes one record that mapping then rejects per row, rather than
 * being dropped silently).
 */
export function extractRecords(body: unknown, recordPath: string): unknown[] {
  const v = readPath(body, recordPath);
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}
