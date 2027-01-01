/**
 * Workspace key (readable-physical-names spec, "Workspace key and schema"): the immutable, globally unique name that
 * becomes the schema `data_<key>`. Check: `^[a-z][a-z0-9_]{0,57}$` and not `^(pg_|supabase_)`. `data_<key>` is at most
 * 63 bytes (5 + 58), and the `data_` prefix keeps every schema clear of public, auth, storage, private, extensions,
 * supabase_* and pg_*; the check still forbids `pg_` and `supabase_` in case the prefix ever changes.
 */
export const WORKSPACE_KEY_RE = /^[a-z][a-z0-9_]{0,57}$/;
const FORBIDDEN_PREFIX_RE = /^(pg_|supabase_)/;
/** A bare `pg` / `supabase` base would turn forbidden as soon as a `_<n>` or `_<hex>` suffix is appended. */
const RESERVED_BASE_RE = /^(pg|supabase)(_|$)/;
const BASE_MAX = 40;
/** Numeric suffixes `_2` … `_21` (20 misses after the base) before the hex fallbacks. */
const MAX_NUMERIC = 21;

const hexOf = (id: string): string => id.replace(/-/g, '').toLowerCase();
/** The last 8 hex of a UUIDv7 are random; the first 8 are a predictable timestamp. */
const tailOf = (id: string): string => hexOf(id).slice(-8);

/** The same test as the DB constraint workspaces_key_check (0020). */
const isValidWorkspaceKey = (k: string): boolean => WORKSPACE_KEY_RE.test(k) && !FORBIDDEN_PREFIX_RE.test(k);

/** The first candidate: slug with `-` → `_`, `_` runs collapsed, edges trimmed, `w_` if a digit or a forbidden prefix leads, cut to 40. */
export function deriveWorkspaceKey(slug: string, id: string): string {
  let base = slug.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (!base) return `w_${tailOf(id)}`;
  if (/^[0-9]/.test(base) || RESERVED_BASE_RE.test(base)) base = `w_${base}`;
  return base.slice(0, BASE_MAX).replace(/_+$/, '');
}

/** `base`, `base_2` … `base_21`, then `base_<last 8 hex of id>`, then `w_<32 hex of id>` (unique by construction). */
export function* keyCandidates(slug: string, id: string): Generator<string> {
  const base = deriveWorkspaceKey(slug, id);
  const hex = hexOf(id);
  const all = [base];
  for (let n = 2; n <= MAX_NUMERIC; n++) all.push(`${base}_${n}`);
  all.push(`${base}_${tailOf(id)}`);
  // Belt and braces: nothing the database would reject as a check violation is ever offered.
  for (const k of all) if (isValidWorkspaceKey(k)) yield k;
  yield `w_${hex}`;
}
