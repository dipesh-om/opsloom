// Changing a connector's base URL to another origin drops its secret on the server (the secret is only sent to the host
// it was set for). The UI asks first, then shows the cleared state after a refetch.

/** The origin of an http(s) URL (scheme, lowercased host, non-default port), or null when it is not one. */
function originOf(url: string): string | null {
  try {
    const u = new URL(url.trim());
    // Other schemes have an opaque origin ("null"): two different ones would compare equal, so they are not compared.
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * Whether saving `after` over `before` must be confirmed: the connector has a secret and the origin changes. A URL that
 * cannot be parsed (either side) counts as an origin change, since nothing says the secret would go to the same host.
 * A path, query or trailing-slash change does not ask.
 */
export function needsHostConfirm(before: string, after: string, hasSecret: boolean): boolean {
  if (!hasSecret) return false;
  const a = originOf(before);
  const b = originOf(after);
  if (a === null || b === null) return true;
  return a !== b;
}

/** Why saving `patch` over the saved connector clears its secret on the server, or null when it does not (or none is set). */
export type SecretClearReason = "host" | "auth";

/**
 * The server also clears the secret when `authType` or `authConfig` changes (reason `auth_changed`). `patch` holds only
 * the changed fields, so a present `authType` or `authConfig` means a change. A host change wins when both apply.
 */
export function secretClearReason(
  savedBaseUrl: string,
  patch: { baseUrl?: string; authType?: unknown; authConfig?: unknown },
  hasSecret: boolean,
): SecretClearReason | null {
  if (!hasSecret) return null;
  if (patch.baseUrl !== undefined && needsHostConfirm(savedBaseUrl, patch.baseUrl, true)) return "host";
  if (patch.authType !== undefined || patch.authConfig !== undefined) return "auth";
  return null;
}

/** The toast after a save: what happened to the secret. `reason` is what was confirmed before saving (null when nothing was). */
export function saveToast(reason: SecretClearReason | null, hadSecret: boolean, savedHasSecret: boolean): { level: "success" | "warning"; text: string } {
  if (reason !== null && !savedHasSecret) {
    return { level: "warning", text: `Saved. The secret was cleared because the ${reason === "host" ? "host" : "authentication"} changed. Set it again.` };
  }
  if (hadSecret && !savedHasSecret) return { level: "warning", text: "Saved. The secret was cleared. Set it again." };
  return { level: "success", text: "Connector saved" };
}
