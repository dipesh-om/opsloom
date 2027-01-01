// Pure rules of the second-factor policy section (SP1-01): the role options, change detection and the labels. The server
// owns the policy (normalises, audits, asks for a second-factor session on a change); this only presents it.
import { isRecord, PlatformHttpError, type MfaPolicyDTO, type RoleDTO } from "@wb/types";

const BASE_ROLES = [
  { key: "owner", name: "Owner" },
  { key: "admin", name: "Admin" },
  { key: "member", name: "Member" },
] as const;

/** The three base roles, then the workspace's custom roles. */
export const policyOptions = (roles: readonly RoleDTO[]): { key: string; name: string; description?: string | null }[] => [
  ...BASE_ROLES.map((r) => ({ ...r })),
  ...roles.filter((r) => !r.isSystem).map((r) => ({ key: r.key, name: r.name, description: r.description })),
];

export const policyUnchanged = (saved: readonly string[] | undefined, picked: readonly string[]): boolean => {
  const a = new Set(saved ?? []);
  return a.size === picked.length && picked.every((k) => a.has(k));
};

/** "3 of 5 members enrolled"; null when no role is required. */
export const enrolmentLabel = (p: MfaPolicyDTO): string | null =>
  p.requiredRoles.length === 0 ? null : `${p.enrolledCount} of ${p.memberCount} ${p.memberCount === 1 ? "member" : "members"} enrolled`;

/** The members table cell: On/Off, or a dash when the server did not say (the caller does not manage members). Never a factor id. */
export const twoStepCell = (enabled: boolean | undefined): "On" | "Off" | "–" => (enabled === undefined ? "–" : enabled ? "On" : "Off");

/** Plain words for the refusals the server gives a policy change (a session without a code, a lock-out); null for anything else. */
export const policyErrorMessage = (e: unknown): string | null => {
  if (!(e instanceof PlatformHttpError)) return null;
  const reason = isRecord(e.details) ? e.details.reason : undefined;
  if (e.code === "mfa_required") {
    return reason === "enrol"
      ? "Turn on a second factor in Account security first; changing this policy needs a session opened with a code."
      : "Sign in again with a code from your authenticator (or a recovery code) to change this policy.";
  }
  if (e.code === "validation_failed" && reason === "would_lock_out_caller") return "This would lock you out: you have not set up a second factor yet. Set one up in Account security first.";
  if (e.code === "validation_failed" && reason === "would_lock_out_owner") return "This would lock out the owner, who has not set up a second factor yet.";
  // the server's other refusals (an unknown role, too many roles) carry their message in details.fields only
  if (e.code === "validation_failed" && isRecord(e.details) && Array.isArray(e.details.fields)) {
    const m = e.details.fields.find((f): f is { message: string } => isRecord(f) && typeof f.message === "string");
    if (m) return m.message;
  }
  return null;
};

/** The server's cap on listed roles (`MFA_POLICY_MAX_ROLES`). */
export const MFA_POLICY_MAX_ROLES = 20;
