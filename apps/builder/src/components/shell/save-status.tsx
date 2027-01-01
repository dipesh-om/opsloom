import * as React from "react";
import { StatusBadge, type StatusTone } from "@wb/ui/blocks/status-badge";

export type SaveKind = "saved" | "saving" | "unsaved" | "error";

const TONE: Record<SaveKind, StatusTone> = { saved: "neutral", saving: "info", unsaved: "warning", error: "danger" };

/** The one header pill for "is my edit stored?" in every designer: Saved / Saving… / Unsaved changes / Not saved. The text is the child; on a phone it truncates (the full text stays in the accessibility tree and the title) so the header's Save stays on screen. */
export function SaveStatus({ kind, children, ...props }: { kind: SaveKind; children: React.ReactNode } & Omit<React.ComponentProps<"span">, "children">) {
  return (
    <StatusBadge role="status" tone={TONE[kind]} data-kind={kind} title={typeof children === "string" ? children : undefined} className="max-w-[8.5rem] sm:max-w-none" {...props}>
      <span className="truncate">{children}</span>
    </StatusBadge>
  );
}
