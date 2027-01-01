"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import type { AttributeDefinitionDTO, NamedCheck, TableDTO, TypeSchema } from "@wb/types";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { CheckTestPanel, ChecksEditor, checksFromRows, rowOfCheck, START_SAMPLE, validChecks, type CheckRow } from "../workflow/checks-editor";
import { startCheckPaths, startCheckProblems } from "./binding-form";
import { sectionTitleClass } from "@wb/ui/lib/typography";

/**
 * "Start checks": named checks that run before every start of a workflow (rev 5): a manual start, an `on_create` or
 * `on_condition` binding, an invoker. A blocking failure refuses the start (an `on_create` check refuses the row
 * create); warnings never block. Same cards and test panel as a transition's Checks tab, with the sample paths
 * `row.*`, `input.*` and `actor.*` (no `calls`).
 *
 * Used by the binding dialog and the workflows tab (`table` is the bound table). Task 11's workflow inspector mounts
 * the same panel for a standalone draft version (`table` null, `inputSchema` the version's; it saves with
 * `PATCH /v1/workflow-versions/:id {startChecks}` and shows the same `invalid_definition` problems).
 *
 * Controlled from the outside only at mount: `value` seeds the rows (remount to load a newer one). `onChange` gets
 * every valid list; `onValidity(false)` says the current rows are not a valid list, so the parent must not offer
 * Save (the panel itself shows "Not saved" and asks the browser to confirm leaving).
 */
export function StartChecksPanel({
  value,
  onChange,
  onValidity,
  table,
  inputSchema = null,
  disabled = false,
  problems = [],
}: {
  value: NamedCheck[];
  onChange: (checks: NamedCheck[]) => void;
  onValidity?: (valid: boolean) => void;
  table: Pick<TableDTO, "columns"> | null;
  inputSchema?: TypeSchema | null;
  disabled?: boolean;
  /** `invalid_definition` problems from the last refused save; shown under the check their path names. */
  problems?: { path: string; message: string }[];
}) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const attributes = useQuery({ queryKey: qk.attributes(wsId), queryFn: () => platform.get<AttributeDefinitionDTO[]>(`/v1/workspaces/${wsId}/attributes`), retry: false });
  const [rows, setRows] = React.useState<CheckRow[]>(() => value.map(rowOfCheck));
  const list = checksFromRows(rows);
  const errorsAt = (n: number): Record<string, string> => (list.ok ? {} : (list.errors[n] ?? {}));

  const edit = (next: CheckRow[]) => {
    setRows(next);
    const built = checksFromRows(next);
    if (built.ok) onChange(built.value);
  };

  const onValidityRef = React.useRef(onValidity);
  React.useEffect(() => {
    onValidityRef.current = onValidity;
  });
  React.useEffect(() => {
    onValidityRef.current?.(list.ok);
  }, [list.ok]);

  const blocked = !list.ok;
  React.useEffect(() => {
    if (!blocked) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [blocked]);

  const paths = startCheckPaths({ columns: table?.columns ?? [], inputSchema, attributes: attributes.data ?? [] });
  const byKey = startCheckProblems(problems, rows.map((r) => r.draft.key));

  return (
    <section data-testid="start-checks-panel" className="space-y-3">
      <div>
        <h3 className={sectionTitleClass}>Start checks</h3>
        <p className="text-xs text-muted-foreground">Checked before every start. A blocking check refuses the start (or the row create, when runs start on create); warnings never block.</p>
      </div>
      <ChecksEditor rows={rows} onRows={edit} errorsAt={errorsAt} extraErrors={byKey} paths={paths} disabled={disabled} emptyText="No start checks." />
      {(byKey[""] ?? []).map((m) => (
        <p key={m} role="alert" className="text-xs text-destructive">
          {m}
        </p>
      ))}
      {blocked && (
        <p role="status" data-testid="start-checks-unsaved" className="rounded-md border border-warning/40 bg-warning-subtle px-2 py-1.5 text-xs text-warning-foreground">
          Not saved: fix the highlighted fields (missing label, message, rule or function, or a key used twice). These edits are lost if you close this or leave the page.
        </p>
      )}
      {rows.length > 0 && <CheckTestPanel checks={list.ok ? list.value : validChecks(rows)} initialSample={START_SAMPLE} note="Start checks see the row, the input and the actor; there are no API call results at a start." />}
    </section>
  );
}
