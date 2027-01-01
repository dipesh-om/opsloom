export type FailurePolicy = { notify?: string[]; fireTransition?: string } | null | undefined;

/**
 * The policy without a deleted role: the role leaves `notify`, an emptied `notify` is dropped, a policy with nothing left is null
 * (no empty object is stored). A policy that does not name the role comes back as it is.
 */
export function stripRoleFromPolicy(policy: FailurePolicy, role: string): { notify?: string[]; fireTransition?: string } | null {
  if (!policy) return null;
  if (!Array.isArray(policy.notify) || !policy.notify.includes(role)) return policy;
  const { notify, ...rest } = policy;
  const left = notify.filter((r) => r !== role);
  const out = left.length > 0 ? { ...rest, notify: left } : rest;
  return Object.keys(out).length > 0 ? out : null;
}
