// What the config-lock banner says and when edits are refused (config as code, Task 27); pure, so it is tested without React.
import type { MeDTO } from "@wb/types";

type Lock = NonNullable<MeDTO["configLock"]>;

/** Whether edits to configuration are refused now: locked and no unlock window running. */
export function configIsLocked(lock: MeDTO["configLock"], now = Date.now()): boolean {
  if (!lock) return false;
  return !(lock.unlockedUntil !== null && new Date(lock.unlockedUntil).getTime() > now);
}

export function configLockText(lock: Lock, now: number, locale?: string): string {
  if (!configIsLocked(lock, now)) {
    const at = new Date(lock.unlockedUntil as string).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
    return `Unlocked until ${at} by ${lock.unlockedBy ?? "an owner"}: edits will show as drift.`;
  }
  const sha = lock.commit ? lock.commit.slice(0, 7) : null;
  return `Managed from git${sha ? `: commit ${sha}` : ""}. Changes go through a reviewed deploy.`;
}
