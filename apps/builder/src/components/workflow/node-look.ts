import type { StateDTO } from "@wb/types";
import type { StatusTone } from "@wb/ui/blocks/status-badge";
import { choiceTone, dotColor } from "@wb/core/table-grid/choice-tone";
import { suggestedStateColor } from "./state-color.ts";

type StateKind = StateDTO["kind"];

export const KIND_LABEL: Record<StateKind, string> = { initial: "Start", normal: "Step", final: "Done", error: "Failed" };

/**
 * The header of a state node. `tone` is the tone of the state's colour, or of its kind's suggested colour when it has none.
 * A colour outside the six gives `tone: "neutral"` and `dot` = that colour, so it still shows.
 */
export function nodeLook(kind: StateKind, color: string | null | undefined): { label: string; tone: StatusTone; dot: string | null } {
  const own = color?.trim() ?? "";
  const used = own === "" ? suggestedStateColor(kind) : own;
  const tone = choiceTone(used);
  return { label: KIND_LABEL[kind], tone: tone ?? "neutral", dot: tone ? null : used };
}

/** The colour of a state's dot in the minimap and the outline: the one `nodeLook` used, as a CSS colour. */
export function stateDotColor(kind: StateKind, color: string | null | undefined): string {
  const own = color?.trim() ?? "";
  return dotColor(own === "" ? suggestedStateColor(kind) : own) ?? suggestedStateColor(kind);
}
