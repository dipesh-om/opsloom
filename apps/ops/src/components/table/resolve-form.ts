import type { ColumnDTO, FormVersionDTO } from "@wb/types";
import { resolveDefinition, type FormDefinition } from "@wb/forms/logic";

/**
 * A published form version's definition bound to the table's columns (spec §2.13.3): bound fields take their type,
 * label, required flag and select options from the column. The stored definition alone leaves a bound select with no options.
 */
export function resolvePublishedDefinition(version: Pick<FormVersionDTO, "definition">, columns: readonly ColumnDTO[]): FormDefinition {
  return resolveDefinition(version.definition as never, [...columns]);
}
