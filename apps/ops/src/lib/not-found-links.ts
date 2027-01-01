// Routes that are not workspaces: a first segment here is not one to link back into.
const NOT_A_WORKSPACE = new Set(["api", "auth", "login", "invite"]);

/**
 * The workspace segment of `pathname` to offer "My tasks" for, or null. Only a workspace the person belongs to (by slug or id): for any other
 * first segment `/<segment>/tasks` is itself a not-found page, a dead end.
 */
export function workspaceToOffer(pathname: string, mine: ReadonlyArray<{ id: string; slug: string | null }>): string | null {
  const seg = pathname.split("/")[1];
  if (!seg || NOT_A_WORKSPACE.has(seg)) return null;
  return mine.some((w) => w.id === seg || w.slug === seg) ? seg : null;
}
