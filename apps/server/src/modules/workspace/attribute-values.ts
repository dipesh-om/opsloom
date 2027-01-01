import type { AttributeDefinitionDTO } from '@wb/types';
import { PlatformError } from '../../common/errors';

/** Longest `text` attribute value (spec §5.2 attribute definitions; plan Task 5). */
const ATTRIBUTE_TEXT_MAX = 500;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `YYYY-MM-DD` naming a real calendar day (2026-02-30 is refused). */
function isDate(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === v;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const optionValues = (def: Pick<AttributeDefinitionDTO, 'options'>): Set<string> => new Set((def.options ?? []).map((o) => o.value));

/** Row ids are stored lower-case (what Postgres returns), so scope comparisons are exact. */
const lowerIds = (v: unknown): unknown => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()) : String(v).toLowerCase());

/** The problem with `value` for `def`, or null when it is valid. */
function problemOf(def: Pick<AttributeDefinitionDTO, 'type' | 'options' | 'source'>, value: unknown): string | null {
  switch (def.type) {
    case 'text':
      if (typeof value !== 'string') return 'Must be text';
      return value.length > ATTRIBUTE_TEXT_MAX ? `At most ${ATTRIBUTE_TEXT_MAX} characters` : null;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'Must be a number';
    case 'boolean':
      return typeof value === 'boolean' ? null : 'Must be true or false';
    case 'date':
      return isDate(value) ? null : 'Must be a date (YYYY-MM-DD)';
    case 'select':
      if (def.source) return typeof value === 'string' && UUID_RE.test(value) ? null : 'Must be a row id';
      return typeof value === 'string' && optionValues(def).has(value) ? null : 'Must be one of the options';
    case 'multi_select': {
      if (!Array.isArray(value)) return 'Must be a list of options';
      if (def.source) {
        if (!value.every((v) => typeof v === 'string' && UUID_RE.test(v))) return 'Must be a list of row ids';
        return new Set(value.map((v) => (v as string).toLowerCase())).size === value.length ? null : 'Options must not repeat';
      }
      const allowed = optionValues(def);
      if (!value.every((v) => typeof v === 'string' && allowed.has(v))) return 'Must be a list of options';
      return new Set(value).size === value.length ? null : 'Options must not repeat';
    }
    case 'member':
      return typeof value === 'string' && UUID_RE.test(value) ? null : 'Must be a member id';
    default:
      return 'Unknown attribute type';
  }
}

/**
 * Member attribute values typed by the workspace's attribute definitions (spec §5.2 "Members": unknown keys and wrongly
 * typed values are refused). `null` clears a value (the key is left out of the result). Every failing key is reported
 * at once: 422 `bad_attributes` with `details {errors: Record<key, message>}`. Returns the values to store.
 */
export function validateAttributes(
  defs: readonly Pick<AttributeDefinitionDTO, 'key' | 'type' | 'options' | 'source'>[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const errors: Record<string, string> = {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    const def = byKey.get(key);
    if (!def) {
      errors[key] = 'Unknown attribute';
      continue;
    }
    if (value === null) continue;
    const problem = problemOf(def, value);
    if (problem) errors[key] = problem;
    else out[key] = def.source || def.type === 'member' ? lowerIds(value) : value;
  }
  if (Object.keys(errors).length > 0) throw new PlatformError('bad_attributes', 'Some attribute values are not valid.', { errors });
  return out;
}

export { assertMembersActive, assertSourcedRowsExist } from './attribute-source';
