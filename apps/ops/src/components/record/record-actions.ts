import type { AvailableTransitionDTO, RowDetailDTO, RunSummaryDTO, TableWorkflowDTO } from "@wb/types";
import { canStart } from "@wb/core/table-grid/start-policy";

export type HeaderAction =
  | { kind: "transition"; id: string; label: string; run: RunSummaryDTO; transition: AvailableTransitionDTO }
  | { kind: "start"; id: string; label: string; statusColumnId: string };

/**
 * What the record header offers now, per visible status column: the transitions of its running run, else Start when the
 * workflow can be started. With more than one status column each label carries its column's name.
 */
export function headerActions(detail: RowDetailDTO, workflows: readonly TableWorkflowDTO[]): HeaderAction[] {
  const panels = detail.statuses.flatMap((s) => {
    const column = detail.columns.find((c) => c.id === s.statusColumnId);
    return column && detail.access.columns[column.key] !== "hidden" ? [{ s, column }] : [];
  });
  const name = (label: string, columnLabel: string) => (panels.length > 1 ? `${label} (${columnLabel})` : label);
  return panels.flatMap(({ s, column }) => {
    if (s.run && s.run.status === "running") {
      const run = s.run;
      return s.available.map((t): HeaderAction => ({ kind: "transition", id: `${column.id}:${t.key}`, label: name(t.name, column.label), run, transition: t }));
    }
    const binding = workflows.find((w) => w.statusColumnId === column.id);
    return canStart(binding, s.run, s.state, detail.access.startable)
      ? [{ kind: "start", id: `${column.id}:start`, label: name("Start", column.label), statusColumnId: column.id } as HeaderAction]
      : [];
  });
}
