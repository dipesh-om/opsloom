import type { GridCellState } from "./types";

/** The text for a cell whose save failed or conflicted (nothing while a retry is in flight), for the icon's tooltip, the sr-only description and the live region. */
export function cellProblem(state: GridCellState | null | undefined): string | undefined {
  if (state?.pending) return undefined;
  if (state?.error) return state.error;
  if (state?.conflict) return "Changed by someone else; resolve the edit conflict";
  return undefined;
}
