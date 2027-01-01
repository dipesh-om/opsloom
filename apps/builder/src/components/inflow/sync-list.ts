import type { InflowRunStatus, InflowSync } from "@wb/types";
import { describeCron } from "./schedule.ts";

export type Tone = "info" | "success" | "danger" | "warning" | "muted";

const BADGES: Record<InflowRunStatus, { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "muted" },
  running: { label: "Running", tone: "info" },
  paused: { label: "Paused", tone: "warning" },
  succeeded: { label: "Succeeded", tone: "success" },
  partial: { label: "Partial", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "muted" },
};

export const inflowRunBadge = (s: InflowRunStatus): { label: string; tone: Tone } => BADGES[s];

const TRIGGERS: Record<InflowSync["trigger"], string> = { schedule: "Schedule", webhook: "Webhook", manual: "Manual" };
export const triggerLabel = (t: InflowSync["trigger"]): string => TRIGGERS[t];

/** "Every 15 minutes" for a preset, the cron as stored for a custom one, "-" when the sync is not scheduled. */
export function scheduleText(s: Pick<InflowSync, "trigger" | "scheduleCron">): string {
  return s.trigger === "schedule" && s.scheduleCron ? describeCron(s.scheduleCron) : "-";
}
