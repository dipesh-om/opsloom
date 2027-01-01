import { relativeTime } from "../format.ts";
import { PlatformHttpError, type SecurityEventKind } from "@wb/types";

/** A device in plain words from a user agent: `Chrome on Windows`. Unknown or missing text is `Unknown device`. Never echoes the raw string. */
export function describeDevice(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").trim();
  if (!ua) return "Unknown device";
  const browser = /\bEdg(?:e|A|iOS)?\//.test(ua)
    ? "Edge"
    : /\bOPR\/|\bOpera\b/.test(ua)
      ? "Opera"
      : /\b(?:Firefox|FxiOS)\//.test(ua)
        ? "Firefox"
        : /\b(?:Chrome|CriOS)\//.test(ua)
          ? "Chrome"
          : /\bSafari\//.test(ua)
            ? "Safari"
            : /^(?:curl|node|undici|python|Go-http)/i.test(ua)
              ? "Command line"
              : null;
  const os = /\bAndroid\b/.test(ua)
    ? "Android"
    : /\b(?:iPhone|iPad|iPod)\b/.test(ua)
      ? "iOS"
      : /\bWindows\b/.test(ua)
        ? "Windows"
        : /\bMac OS X\b|\bMacintosh\b/.test(ua)
          ? "macOS"
          : /\bCrOS\b/.test(ua)
            ? "ChromeOS"
            : /\bLinux\b|\bX11\b/.test(ua)
              ? "Linux"
              : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? "Unknown device";
}

export const EVENT_LABEL: Record<SecurityEventKind, string> = {
  mfa_enabled: "Two-step verification turned on",
  mfa_disabled: "Two-step verification turned off",
  recovery_codes_regenerated: "New recovery codes made",
  recovery_code_used: "A recovery code was used to sign in",
  mfa_failed: "A wrong code was entered",
  session_revoked: "A device was signed out",
  other_sessions_revoked: "Other devices were signed out",
  created_by_gate: "Your account was set up by a workspace migration",
};
/** Plain label for a kind, also for one this build does not know yet (a newer server). */
export const eventLabel = (kind: string): string => (EVENT_LABEL as Record<string, string>)[kind] ?? "Security event";

/** Plain-text reason for a failed session action. */
export function sessionsMessage(error: unknown): { message: string; needsCode?: boolean; gone?: boolean; signedOut?: boolean } {
  if (error instanceof PlatformHttpError) {
    if (error.status === 401) return { message: "You are signed out. Sign in again.", signedOut: true };
    if (error.code === "mfa_required") return { message: "This session was not opened with a code. Sign in again with your code to sign devices out.", needsCode: true };
    if (error.status === 404) return { message: "That device is already signed out.", gone: true };
    if (error.status === 429) return { message: "Too many requests. Wait a minute and try again." };
  }
  return { message: "Something went wrong. Try again." };
}

export const revokedMessage = (n: number): string => (n === 0 ? "No other devices were signed in." : `Signed out ${n} other ${n === 1 ? "device" : "devices"}.`);

/** What tells two identical devices apart: `Chrome on Windows (last active 5m ago, 10.0.0.1)`. */
export const deviceDetail = (userAgent: string | null | undefined, lastSeenAt: string, ipAddress: string | null, now?: number): string =>
  `${describeDevice(userAgent)} (last active ${relativeTime(lastSeenAt, now)}${ipAddress ? `, ${ipAddress}` : ""})`;
