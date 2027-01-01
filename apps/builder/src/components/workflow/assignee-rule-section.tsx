"use client";

import * as React from "react";
import type { AssigneeRule, StateDTO } from "@wb/types";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { useBuilder } from "./context";
import { useBoundTable, useRoles } from "./data";
import { draftOfRule, memberColumns, ruleOfDraft, takesRule, type OnEmptyKind, type RuleDraft, type RuleKind } from "./assignee-rule";
import { SaveHint, useGraphWrite } from "./transition-inspector/shared";
import { useRerender, useSaveChannel } from "./transition-inspector/use-serial-save";

const KIND_LABEL: Record<RuleKind, string> = {
  none: "Nobody (assign by hand)",
  role: "Everyone with a role",
  column: "The person in a column",
  round_robin: "Take turns in a role (not yet)",
};
const ON_EMPTY_LABEL: Record<OnEmptyKind, string> = { unassigned: "Leave it unassigned", role: "Give it to a role" };

/**
 * "Assign to" (SP3-00 R9-3): who a run's row is assigned to when it enters this state. The rule is stored with the version and
 * checked when written and again at publish; automatic assignment itself comes with the engine step (R9-1), which the hint says.
 * A rule is saved as soon as it is complete; an unfinished one shows what is missing and nothing is sent. Final and error
 * states have nobody working on them and take no rule, so the section is not shown there.
 */
export function AssigneeRuleSection({ state }: { state: StateDTO }) {
  const b = useBuilder();
  const w = useGraphWrite();
  const table = useBoundTable(b.graph.workflow.tableId);
  const { options: roles } = useRoles();
  const [draft, setDraft] = React.useState<RuleDraft>(() => draftOfRule(state.assigneeRule));
  const rerender = useRerender();
  const { channel, snapshot } = useSaveChannel<{ rule: AssigneeRule | null }>(`assignee-rule:${state.id}`, {
    save: async (v) => {
      await w.platform.patch(`/v1/states/${state.id}`, { assigneeRule: v.rule });
      await w.saved();
    },
    onError: w.onFailure,
    delayMs: 0,
  });
  if (!takesRule(state.kind)) return null;
  const bound = b.graph.workflow.tableId !== null;
  const columns = table.data ? memberColumns(table.data.columns) : null;
  const parsed = ruleOfDraft(draft);
  const edit = (next: RuleDraft) => {
    setDraft(next);
    const out = ruleOfDraft(next);
    if (out.ok) channel.push({ rule: out.rule });
    rerender();
  };
  const roleSelect = (label: string, value: string, set: (key: string) => void) => {
    const known = roles.some((r) => r.key === value);
    return (
      <Select value={value} disabled={!w.editable} onValueChange={set}>
        <SelectTrigger size="sm" className="w-48" aria-label={label}>
          <SelectValue placeholder="Pick a role" />
        </SelectTrigger>
        <SelectContent>
          {value && !known && <SelectItem value={value}>{value} (no such role)</SelectItem>}
          {roles.map((r) => (
            <SelectItem key={r.key} value={r.key}>
              {r.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  };
  return (
    <section className="space-y-2" data-testid="assignee-rule">
      <div>
        <h3 className={sectionTitleClass}>Assign to</h3>
        <p className="text-xs text-muted-foreground">Who the row is assigned to when a run enters this state. Saved with the workflow; the engine starts assigning automatically in a later release.</p>
      </div>
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={`assign-kind-${state.id}`} className="text-sm font-medium">
          Assign to
        </Label>
        <Select value={draft.kind} disabled={!w.editable} onValueChange={(v) => edit({ ...draft, kind: v as RuleKind })}>
          <SelectTrigger id={`assign-kind-${state.id}`} size="sm" className="w-56" aria-label="Assign to">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(KIND_LABEL) as RuleKind[])
              // round-robin cannot be published yet: it is offered only to show a rule that is already stored
              .filter((k) => k !== "round_robin" || draft.kind === "round_robin")
              .map((k) => (
                <SelectItem key={k} value={k} disabled={k === "round_robin"}>
                  {KIND_LABEL[k]}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      </div>
      {(draft.kind === "role" || draft.kind === "round_robin") && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm">Role</span>
          {roleSelect("Role to assign to", draft.roleKey, (roleKey) => edit({ ...draft, roleKey }))}
        </div>
      )}
      {draft.kind === "column" &&
        (!bound ? (
          <p className="text-xs text-muted-foreground">A column rule needs a workflow bound to a table.</p>
        ) : columns === null ? (
          <p className="text-xs text-muted-foreground">Loading…</p>
        ) : columns.length === 0 && !draft.columnKey ? (
          <p className="text-xs text-muted-foreground">The table has no member column to name a person.</p>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm">Column</span>
            <Select value={draft.columnKey} disabled={!w.editable} onValueChange={(columnKey) => edit({ ...draft, columnKey })}>
              <SelectTrigger size="sm" className="w-48" aria-label="Column that names the person">
                <SelectValue placeholder="Pick a column" />
              </SelectTrigger>
              <SelectContent>
                {draft.columnKey && !columns.some((c) => c.key === draft.columnKey) && <SelectItem value={draft.columnKey}>{draft.columnKey} (no such column)</SelectItem>}
                {columns.map((c) => (
                  <SelectItem key={c.key} value={c.key}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
      {draft.kind !== "none" && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm">If nobody is found</span>
          <Select value={draft.onEmpty} disabled={!w.editable} onValueChange={(v) => edit({ ...draft, onEmpty: v as OnEmptyKind })}>
            <SelectTrigger size="sm" className="w-48" aria-label="If nobody is found">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(ON_EMPTY_LABEL) as OnEmptyKind[]).map((k) => (
                <SelectItem key={k} value={k}>
                  {ON_EMPTY_LABEL[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {draft.kind !== "none" && draft.onEmpty === "role" && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm">Fallback role</span>
          {roleSelect("Fallback role", draft.onEmptyRole, (onEmptyRole) => edit({ ...draft, onEmptyRole }))}
        </div>
      )}
      {!parsed.ok && (
        <p data-testid="assignee-rule-missing" className="text-xs text-muted-foreground">
          Not saved yet. {parsed.missing}
        </p>
      )}
      <SaveHint snapshot={snapshot} />
    </section>
  );
}
