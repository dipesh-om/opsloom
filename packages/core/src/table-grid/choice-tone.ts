import type { StatusTone } from "@wb/ui/blocks/status-badge";

/** The six colours the builder offers for a workflow state, and the theme tone each one draws as. */
const TONES: Record<string, StatusTone> = {
  "#64748b": "neutral",
  "#2563eb": "info",
  "#16a34a": "success",
  "#d97706": "warning",
  "#dc2626": "danger",
  "#9333ea": "accent-2",
};

/** The status tone for a choice colour; null for any other colour (custom hex, name, empty), which keeps its solid pill. */
export function choiceTone(color: string | null | undefined): StatusTone | null {
  return TONES[color?.trim().toLowerCase() ?? ""] ?? null;
}

const DOTS: Record<StatusTone, string> = {
  neutral: "var(--muted-foreground)",
  info: "var(--info)",
  success: "var(--success)",
  warning: "var(--warning)",
  danger: "var(--destructive)",
  "accent-2": "var(--accent-2)",
};

/** The CSS colour of a choice's dot: the tone's token, any other colour as given (trimmed), null when there is none. */
export function dotColor(color: string | null | undefined): string | null {
  const tone = choiceTone(color);
  if (tone) return DOTS[tone];
  return color?.trim() || null;
}
