import type { RateLimitScope, RateLimitedBucketKind } from "@wb/types";
import type { StatusTone } from "@wb/ui/blocks/status-badge";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The server refuses a half-typed id, so only a full one is sent. */
export function isWorkspaceId(text: string): boolean {
  return UUID_RE.test(text.trim());
}

/** Red when a bucket is (nearly) empty, amber when low, green otherwise; route buckets have no fill. */
export function fillTone(fillPercent: number | null): StatusTone {
  if (fillPercent === null) return "neutral";
  if (fillPercent <= 10) return "danger";
  if (fillPercent <= 40) return "warning";
  return "success";
}

const SCOPE_LABEL: Record<RateLimitScope, string> = { workspace: "Per workspace", user: "Per signed-in user", api_key: "Per API key" };
export const scopeLabel = (s: RateLimitScope): string => SCOPE_LABEL[s];

export function overrideRows(overrides: Record<string, number>): { key: string; value: number }[] {
  return Object.entries(overrides)
    .map(([key, value]) => ({ key, value }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

const KIND_PREFIX: Record<RateLimitedBucketKind, string> = {
  workspace: "",
  user: "",
  api_key: "",
  route: "Route ",
  inflow: "Inflow ",
  integration: "Integration ",
  host_verify: "",
};
/** Words before a bucket label that say what sort of bucket it is (the label alone, e.g. `export`, would not). */
export const kindPrefix = (k: RateLimitedBucketKind): string => KIND_PREFIX[k];
