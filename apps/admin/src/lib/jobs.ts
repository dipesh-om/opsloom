import type { AccessGrantDTO, PlatformJobDTO, PlatformMeDTO, PlatformJobsQuery } from "@wb/types";

/** The API caps a retry request at 100 ids. */
const RETRY_BATCH = 100;

export const ALL = "all";

/** The server rejects a non-UUID workspace filter, so a half-typed id is not sent. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type JobFilters = { workspace: string; status: string; queue: string; kind: string };

/** Filter state of the jobs page to the `GET /v1/platform/jobs` query: blank and "all" values are left out. */
export function jobFiltersToQuery(f: JobFilters): Partial<Record<keyof PlatformJobsQuery, string>> {
  const out: Partial<Record<keyof PlatformJobsQuery, string>> = {};
  const w = f.workspace.trim();
  const k = f.kind.trim();
  if (UUID_RE.test(w)) out.workspace = w;
  if (f.status && f.status !== ALL) out.status = f.status;
  if (f.queue && f.queue !== ALL) out.queue = f.queue;
  if (k) out.kind = k;
  return out;
}

/** The dead-letter page's workspace filter. */
export function dlqFiltersToQuery(f: { workspace: string }): { workspace?: string } {
  const w = f.workspace.trim();
  return UUID_RE.test(w) ? { workspace: w } : {};
}

export function canManageJobs(me: Pick<PlatformMeDTO, "permissions">): boolean {
  return me.permissions.includes("manage_platform_jobs");
}

/** Only failed or dead jobs can be retried. */
export function isRetryable(job: Pick<PlatformJobDTO, "status">): boolean {
  return job.status === "dead" || job.status === "failed";
}

/** Split ids into request-sized batches (the API takes at most 100 per call). */
export function chunk<T>(items: readonly T[], size = RETRY_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Revoke is offered to the grant's holder, or to anyone with `request_break_glass`, and only while the grant is active. */
export function canRevokeGrant(me: Pick<PlatformMeDTO, "userId" | "permissions">, grant: Pick<AccessGrantDTO, "userId" | "state">): boolean {
  if (grant.state !== "active") return false;
  return grant.userId === me.userId || me.permissions.includes("request_break_glass");
}

const HIDDEN_LABEL: Record<AccessGrantDTO["includeHidden"], string> = {
  none: "Not requested",
  pending: "Requested",
  approved: "Approved",
  refused: "Refused",
};

export function hiddenColumnsLabel(state: string): string {
  return (HIDDEN_LABEL as Record<string, string | undefined>)[state] ?? state;
}

const MIN_DURATION = 15;
const MAX_DURATION = 240;

/** The break-glass duration field: a whole number of minutes from 15 to 240. */
export function validDuration(text: string): boolean {
  if (text.trim() === "") return false;
  const n = Number(text);
  return Number.isInteger(n) && n >= MIN_DURATION && n <= MAX_DURATION;
}
