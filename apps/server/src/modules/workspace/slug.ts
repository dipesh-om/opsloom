/** Workspace slugs (spec §5.2): 1–48 lowercase letters, digits or dashes, never UUID-shaped (0001's check). */
const SLUG_MAX = 48;
const SLUG_RE = /^[a-z0-9-]{1,48}$/;
/** Same shape as the `workspaces.slug` check: `private.resolve_workspace` reads such a segment as an id. */
const UUID_SHAPED_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FALLBACK = 'workspace';

/** A value the `workspaces.slug` check accepts. */
export const isSlug = (s: string): boolean => SLUG_RE.test(s) && !UUID_SHAPED_RE.test(s);

const trimDashes = (s: string): string => s.replace(/^-+|-+$/g, '');

/**
 * URL slug from a display name: NFKD, combining marks stripped, lower-cased, runs of anything but `[a-z0-9]` → `-`,
 * dashes trimmed, cut to 48 (no trailing dash); empty → `workspace`. A UUID-shaped result (a workspace named like an
 * id) is prefixed `ws-`, so the slug never reads as an id.
 */
export function slugify(name: string): string {
  const s = trimDashes(
    trimDashes(
      name
        .normalize('NFKD')
        .replace(/\p{M}+/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-'),
    ).slice(0, SLUG_MAX),
  );
  if (!s) return FALLBACK;
  return UUID_SHAPED_RE.test(s) ? `ws-${s}` : s;
}

/** The n-th candidate for `base` (n ≥ 1): `base`, `base-2`, `base-3` …, the base cut so the result stays ≤ 48. */
export function slugCandidate(base: string, n: number): string {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  const head = trimDashes(base.slice(0, SLUG_MAX - suffix.length)) || FALLBACK;
  return `${head}${suffix}`;
}
