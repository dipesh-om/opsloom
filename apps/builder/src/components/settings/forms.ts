// The workspace settings form and the invite email box, as plain data (importable by `node --test`).
import type { UpdateWorkspaceRequest, WorkspaceDTO } from "@wb/types";

// The server's own patterns (workspaces.service.ts, slug.ts): punycode and digit-only labels are fine, and a slug that
// looks like an id is refused because addresses accept either.
export const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
export const SLUG_RE = /^[a-z0-9-]{1,48}$/;
export const UUID_SHAPED_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME_RANGE = { min: 1, max: 80 } as const;
export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_INVITES = 50;
export const DEPTH_RANGE = { min: 1, max: 50 } as const;

export type WorkspaceDraft = { name: string; slug: string; domains: string; defaultRoleKeys: string[]; maxInvokeDepth: string };
export type DraftErrors = Partial<Record<"name" | "slug" | "domains" | "maxInvokeDepth", string>>;

export const splitDomains = (t: string): string[] => [
  ...new Set(
    t
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase().replace(/^@/, ""))
      .filter(Boolean),
  ),
];

export const splitEmails = (t: string): string[] => [
  ...new Set(
    t
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  ),
];

export const draftOf = (ws: WorkspaceDTO): WorkspaceDraft => ({
  name: ws.name,
  slug: ws.slug,
  domains: ws.allowedEmailDomains.join(", "),
  defaultRoleKeys: [...ws.defaultRoleKeys],
  maxInvokeDepth: String(ws.maxInvokeDepth),
});

const normSlug = (t: string) => t.trim().toLowerCase();
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameSet = (a: readonly string[], b: readonly string[]) => sameList([...a].sort(), [...b].sort());

/** The fields of `d` that differ from the baseline `base` (compared as they would be sent). */
function changedFields(base: WorkspaceDraft, d: WorkspaceDraft): (keyof WorkspaceDraft)[] {
  const out: (keyof WorkspaceDraft)[] = [];
  if (d.name.trim() !== base.name.trim()) out.push("name");
  if (normSlug(d.slug) !== normSlug(base.slug)) out.push("slug");
  if (!sameList(splitDomains(d.domains), splitDomains(base.domains))) out.push("domains");
  if (!sameSet(d.defaultRoleKeys, base.defaultRoleKeys)) out.push("defaultRoleKeys");
  if (d.maxInvokeDepth.trim() !== base.maxInvokeDepth.trim()) out.push("maxInvokeDepth");
  return out;
}

/** Validation of the fields the user changed against `base` (an unchanged field is the server's to have accepted). */
export function validateDraft(d: WorkspaceDraft, base?: WorkspaceDraft): DraftErrors {
  const e: DraftErrors = {};
  const changed = new Set<string>(base ? changedFields(base, d) : ["name", "slug", "domains", "maxInvokeDepth"]);
  if (changed.has("name")) {
    const n = d.name.trim().length;
    if (n < NAME_RANGE.min || n > NAME_RANGE.max) e.name = `${NAME_RANGE.min} to ${NAME_RANGE.max} characters`;
  }
  if (changed.has("slug")) {
    const slug = normSlug(d.slug);
    if (!SLUG_RE.test(slug) || UUID_SHAPED_RE.test(slug)) e.slug = "1 to 48 lowercase letters, digits or dashes (not an id)";
  }
  if (changed.has("domains")) {
    const bad = splitDomains(d.domains).filter((x) => !DOMAIN_RE.test(x));
    if (bad.length) e.domains = `Not a domain: ${bad.join(", ")}`;
  }
  if (changed.has("maxInvokeDepth")) {
    const depth = Number(d.maxInvokeDepth);
    if (d.maxInvokeDepth.trim() === "" || !Number.isInteger(depth) || depth < DEPTH_RANGE.min || depth > DEPTH_RANGE.max) {
      e.maxInvokeDepth = `A whole number from ${DEPTH_RANGE.min} to ${DEPTH_RANGE.max}`;
    }
  }
  return e;
}

/** The PATCH body: only the fields changed against the baseline the draft was seeded from (assumes it is valid). */
export function updateOf(base: WorkspaceDraft, d: WorkspaceDraft): UpdateWorkspaceRequest {
  const out: UpdateWorkspaceRequest = {};
  for (const f of changedFields(base, d)) {
    if (f === "name") out.name = d.name.trim();
    else if (f === "slug") out.slug = normSlug(d.slug);
    else if (f === "domains") out.allowedEmailDomains = splitDomains(d.domains);
    else if (f === "defaultRoleKeys") out.defaultRoleKeys = d.defaultRoleKeys;
    else out.maxInvokeDepth = Number(d.maxInvokeDepth);
  }
  return out;
}

export const isUnsaved = (base: WorkspaceDraft, d: WorkspaceDraft): boolean => changedFields(base, d).length > 0;

/** `d` with every field the user has not touched (equal to `oldBase`) re-seeded from `newBase`, so a refetch shows
 * another admin's change and saving never sends the stale value back. */
export function rebaseDraft(oldBase: WorkspaceDraft, d: WorkspaceDraft, newBase: WorkspaceDraft): WorkspaceDraft {
  const touched = new Set(changedFields(oldBase, d));
  return {
    name: touched.has("name") ? d.name : newBase.name,
    slug: touched.has("slug") ? d.slug : newBase.slug,
    domains: touched.has("domains") ? d.domains : newBase.domains,
    defaultRoleKeys: touched.has("defaultRoleKeys") ? d.defaultRoleKeys : [...newBase.defaultRoleKeys],
    maxInvokeDepth: touched.has("maxInvokeDepth") ? d.maxInvokeDepth : newBase.maxInvokeDepth,
  };
}

export function inviteEmailsError(text: string): string | null {
  const emails = splitEmails(text);
  if (emails.length === 0) return "Enter at least one email";
  if (emails.length > MAX_INVITES) return `At most ${MAX_INVITES} at a time`;
  const bad = emails.filter((e) => !EMAIL_RE.test(e));
  return bad.length ? `Not an email: ${bad.join(", ")}` : null;
}
