// The access handed to the preview grid, failing closed on columns: every column of the table gets an explicit level
// from the explained access (a column the access does not list, or a name like `constructor`, is hidden), so the grid
// can never fall back to showing a column the server did not grant.
import type { ColumnDTO, EffectiveAccess } from "@wb/types";
import { columnLevel } from "./view-as.ts";

export function withExplicitColumns<A extends EffectiveAccess>(access: A, columns: readonly Pick<ColumnDTO, "key" | "id">[]): A {
  const out: Record<string, EffectiveAccess["columns"][string]> = {};
  for (const c of columns) Object.defineProperty(out, c.key, { value: columnLevel(access, c), enumerable: true, writable: true, configurable: true });
  return { ...access, columns: out };
}
