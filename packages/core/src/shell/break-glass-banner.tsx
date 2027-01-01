"use client";

// The break-glass banner (02-interfaces.md §12.10, Track X): shown above the page while a platform administrator reads a
// workspace under a grant (`MeDTO.breakGlass` is set). It says what the workspace's own members are told about it: the
// access is read-only, when it ends, that the workspace can see it, and what became of the hidden-columns request.
import * as React from "react";
import { ShieldAlertIcon } from "lucide-react";
import type { IncludeHiddenState, MeDTO } from "@wb/types";
import { BREAK_GLASS_ENDED_EVENT } from "../platform/client";
import { breakGlassEndedMatches } from "../platform/bg-cookie";

const HIDDEN_TEXT: Record<IncludeHiddenState, string> = {
  none: "not included",
  pending: "requested",
  approved: "included",
  refused: "not included",
};

/** "Read-only platform access · expires 14:32 · visible to this workspace · hidden columns: not included | requested | included" */
export function breakGlassText(bg: NonNullable<MeDTO["breakGlass"]>, now: number, locale?: string): string {
  const expires = new Date(bg.expiresAt);
  if (expires.getTime() <= now) return "Read-only platform access has ended";
  const at = expires.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  return `Read-only platform access · expires ${at} · visible to this workspace · hidden columns: ${HIDDEN_TEXT[bg.includeHidden]}`;
}

export function BreakGlassBanner({ me }: { me: Pick<MeDTO, "breakGlass" | "workspaceId"> }) {
  const bg = me.breakGlass;
  // Rendered after mount: the expiry time is the viewer's local time, and a server render would disagree with it.
  const [now, setNow] = React.useState<number | null>(null);
  const [ended, setEnded] = React.useState(false);
  // this banner's own grant and workspace, read by the listener below
  const own = React.useRef<{ grantId?: string; workspaceId?: string }>({});
  own.current = { grantId: bg?.grantId, workspaceId: me.workspaceId };
  React.useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 15_000);
    const onEnded = (e: Event) => {
      // only this banner's own grant: the event names the grant (or, failing that, the workspace id) that ended
      const d = (e as CustomEvent<{ key?: string; grantId?: string }>).detail;
      if (breakGlassEndedMatches(d, own.current)) setEnded(true);
    };
    window.addEventListener(BREAK_GLASS_ENDED_EVENT, onEnded);
    return () => {
      clearInterval(t);
      window.removeEventListener(BREAK_GLASS_ENDED_EVENT, onEnded);
    };
  }, []);
  if (!bg) return null;
  const over = ended || (now !== null && new Date(bg.expiresAt).getTime() <= now);
  return (
    <div
      role="status"
      data-testid="break-glass-banner"
      data-state={over ? "ended" : "active"}
      data-hidden-columns={bg.includeHidden}
      className="flex items-center gap-2 border-b border-warning/40 bg-warning-subtle px-4 py-1.5 text-xs font-medium text-warning-foreground"
      suppressHydrationWarning
    >
      <ShieldAlertIcon className="size-3.5 shrink-0" />
      <span>{over ? "Your break-glass access has ended" : now === null ? "Read-only platform access" : breakGlassText(bg, now)}</span>
    </div>
  );
}
