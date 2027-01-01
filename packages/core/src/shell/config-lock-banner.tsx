"use client";

// The config-lock banner (config as code, Task 27): shown above the page while the workspace's configuration is locked
// (`MeDTO.configLock` is set). Locked: where the configuration is managed from. Unlocked by an owner (break-glass window):
// until when, and that edits will show as drift.
import * as React from "react";
import { LockIcon, LockOpenIcon } from "lucide-react";
import type { MeDTO } from "@wb/types";
import { configIsLocked, configLockText } from "./config-lock";

export { configIsLocked, configLockText };

export function ConfigLockBanner({ me }: { me: Pick<MeDTO, "configLock"> }) {
  const lock = me.configLock;
  // Rendered after mount: the window's end is shown in the viewer's local time, and a server render would disagree with it.
  const [now, setNow] = React.useState<number | null>(null);
  React.useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  if (!lock) return null;
  const locked = configIsLocked(lock, now ?? Date.now());
  const Icon = locked ? LockIcon : LockOpenIcon;
  return (
    <div
      role="status"
      data-testid="config-lock-banner"
      data-state={locked ? "locked" : "unlocked"}
      className="flex items-center gap-2 border-b border-warning/40 bg-warning-subtle px-4 py-1.5 text-xs font-medium text-warning-foreground"
      suppressHydrationWarning
    >
      <Icon className="size-3.5 shrink-0" />
      <span>{now === null && !locked ? "Configuration unlocked" : configLockText(lock, now ?? Date.now())}</span>
    </div>
  );
}
