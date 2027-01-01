"use client";

import * as React from "react";
import type { NamedCheck, TransitionDTO } from "@wb/types";
import { conditionPaths } from "../condition-paths";
import { CheckTestPanel, ChecksEditor, checksFromRows, newCheckRow, rowOfCheck, validChecks, type CheckRow } from "../checks-editor";
import { SaveHint, useFormDefinition, useInspector } from "./shared";
import { useSaveChannel, useUnsavedFlag } from "./use-serial-save";

/** Lets the "What must be true" step add a check from its one Add menu. */
export type ChecksHandle = { add: (kind: "rule" | "function") => void };

/**
 * Named checks: blocking or warning, each a rule or a function, with a preview against a sample. `embedded`: shown inside
 * the merged "What must be true" list, which owns the Add menu and the empty text and labels each card's kind.
 */
export function ChecksTab({ transition, embedded = false, onCount, handle }: { transition: TransitionDTO; embedded?: boolean; onCount?: (n: number) => void; handle?: React.Ref<ChecksHandle> }) {
  const i = useInspector(transition);
  const { definition } = useFormDefinition(transition.formId);
  const { channel, snapshot } = useSaveChannel<NamedCheck[]>(`checks:${transition.id}`, {
    save: async (checks) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, { checks });
      await i.saved();
    },
    onError: i.onFailure,
  });
  // A remount starts from the list last pushed, not from a graph that has not refetched yet.
  const [rows, setRows] = React.useState<CheckRow[]>(() => (channel.pendingValue() ?? transition.checks).map(rowOfCheck));
  React.useEffect(() => {
    onCount?.(rows.length);
  }, [onCount, rows.length]);

  const list = checksFromRows(rows);
  const errorsAt = (n: number): Record<string, string> => (list.ok ? {} : (list.errors[n] ?? {}));

  // Only a fully valid list is saved; while any check has errors the last saved list stays as it is.
  const edit = (next: CheckRow[]) => {
    setRows(next);
    const built = checksFromRows(next);
    if (built.ok) channel.push(built.value);
  };

  // Edits held back by errors are lost if the person leaves: say so, and ask the browser to confirm closing the tab.
  const blocked = !list.ok;
  React.useEffect(() => {
    if (!blocked) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [blocked]);
  useUnsavedFlag(`checks:${transition.id}`, blocked);

  // Appends to the list as it is now (not as of the last render): two quick adds keep both.
  const rowsRef = React.useRef(rows);
  React.useEffect(() => {
    rowsRef.current = rows;
  });
  React.useImperativeHandle(handle, () => ({
    add: (kind) => {
      const next = [...rowsRef.current, newCheckRow(rowsRef.current, kind)];
      rowsRef.current = next;
      edit(next);
    },
  }));

  const paths = conditionPaths({ columns: i.table?.columns ?? [], runVariables: i.b.graph.version.runVariablesSchema, form: definition, attributes: i.attributes });

  return (
    <div className="space-y-4" data-testid="checks-tab">
      <ChecksEditor rows={rows} onRows={edit} errorsAt={errorsAt} paths={paths} disabled={!i.editable} emptyText={embedded ? "" : "No checks. Add one to refuse or warn before the transition commits."} hideAdd={embedded} showKind={embedded} />
      <SaveHint snapshot={snapshot} />
      {blocked && (
        <p role="status" data-testid="checks-unsaved" className="rounded-md border border-warning/40 bg-warning-subtle px-2 py-1.5 text-xs text-warning-foreground">
          Not saved: fix the highlighted fields (missing label, message, rule or function, or a key used twice). These edits are lost if you select another transition or leave the page.
        </p>
      )}
      <CheckTestPanel checks={list.ok ? list.value : validChecks(rows)} />
    </div>
  );
}
