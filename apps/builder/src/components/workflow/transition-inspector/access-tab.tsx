"use client";

import * as React from "react";
import type { TransitionAccessInput, TransitionDTO } from "@wb/types";
import { ConditionEditor } from "@wb/ui/blocks/condition-editor";
import { Field } from "@wb/ui/blocks/field";
import { RolePicker } from "@wb/ui/blocks/role-picker";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Switch } from "@wb/ui/components/switch";
import { useWorkspace } from "@/lib/workspace";
import { parseHours } from "../access-form";
import { CREATOR_NULL_HINT, conditionPaths } from "../condition-paths";
import { isRefusal } from "../fail-text";
import { SaveHint, useFormDefinition, useInspector } from "./shared";
import { useSaveChannel } from "./use-serial-save";

const accessOf = (t: TransitionDTO): TransitionAccessInput => ({
  allowedRoles: t.allowedRoles,
  condition: t.condition,
  requireAssignee: t.requireAssignee,
  fourEyes: t.fourEyes ? { notActorOf: t.fourEyes.notActorOf } : null,
  escalateAfterHours: t.escalateAfterHours,
  escalationRoles: t.escalationRoles,
});

/** Who may fire the transition and when: roles, a condition, the assignee rule, four-eyes and escalation. */
export function AccessTab({ transition }: { transition: TransitionDTO }) {
  const i = useInspector(transition);
  const { can } = useWorkspace();
  const { definition } = useFormDefinition(transition.formId);
  const { channel, snapshot } = useSaveChannel<TransitionAccessInput>(`access:${transition.id}`, {
    save: async (body) => {
      await i.platform.put(`/v1/transitions/${transition.id}/access`, body);
      await i.saved();
    },
    onError: (e) => {
      i.onFailure(e);
      if (isRefusal(e)) {
        // A refused role or attribute: drop what waits and show the last value the server accepted.
        channel.discard();
        const back = channel.lastSaved() ?? accessOf(transition);
        setAccess(back);
        setHours(String(back.escalateAfterHours ?? ""));
      }
    },
  });
  // A remount (tab or selection changed and came back) starts from the value last pushed, not from a stale graph.
  const [access, setAccess] = React.useState<TransitionAccessInput>(() => channel.pendingValue() ?? accessOf(transition));
  const [hours, setHours] = React.useState(() => String(access.escalateAfterHours ?? ""));
  const edit = (patch: Partial<TransitionAccessInput>) => {
    const next = { ...access, ...patch };
    setAccess(next);
    channel.push(next);
  };

  const hoursCheck = parseHours(hours);
  const paths = conditionPaths({ columns: i.table?.columns ?? [], runVariables: i.b.graph.version.runVariablesSchema, form: definition, attributes: i.attributes, rowCreator: true });
  const others = i.b.graph.transitions.filter((t) => t.id !== transition.id);
  const noAccessRight = i.editable && !can("manage_access");
  const d = !i.editable || noAccessRight;

  return (
    <fieldset disabled={d} className="space-y-4" data-testid="access-tab">
      {noAccessRight && <p className="text-xs text-muted-foreground">Changing who can fire a transition needs the Manage access permission.</p>}
      <Field label="Roles that can fire it">
        <div data-testid="roles-picker">
          <RolePicker roles={i.roleOptions} value={access.allowedRoles} onChange={(v) => edit({ allowedRoles: v ?? [] })} aria-label="Roles that can fire it" disabled={d} />
        </div>
      </Field>

      <Field label="Only when" help={`Checked against the record and the person acting. ${CREATOR_NULL_HINT}`}>
        <ConditionEditor
          value={access.condition}
          onChange={(v) => edit({ condition: (v ?? null) as TransitionAccessInput["condition"] })}
          fields={paths.fields}
          refs={paths.refs}
          disabled={d}
          emptyText="No condition: anyone with a role can fire it."
        />
      </Field>

      <div className="flex items-center gap-2">
        <Switch id="require-assignee" checked={access.requireAssignee} onCheckedChange={(v) => edit({ requireAssignee: v })} disabled={d} />
        <Label htmlFor="require-assignee" className="text-sm font-normal">
          Only the assignee can fire it
        </Label>
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Switch
            id="four-eyes"
            checked={access.fourEyes !== null}
            onCheckedChange={(v) => edit({ fourEyes: v ? { notActorOf: others[0]?.key ?? "" } : null })}
            disabled={d || others.length === 0}
          />
          <Label htmlFor="four-eyes" className="text-sm font-normal">
            Four-eyes: someone other than who fired another action
          </Label>
        </div>
        {access.fourEyes && (
          <Field label="Not the actor of">
            <Select value={access.fourEyes.notActorOf} onValueChange={(v) => edit({ fourEyes: { notActorOf: v } })} disabled={d}>
              <SelectTrigger className="w-full" aria-label="Not the actor of">
                <SelectValue placeholder="Choose a transition" />
              </SelectTrigger>
              <SelectContent>
                {others.map((t) => (
                  <SelectItem key={t.key} value={t.key}>
                    {t.name} ({t.key})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        )}
      </div>

      <div className="space-y-2">
        <Field label="Escalate after (hours)" htmlFor="escalate-hours" help="Leave empty for no escalation." error={hoursCheck.ok ? undefined : hoursCheck.error}>
          <Input
            id="escalate-hours"
            aria-invalid={hoursCheck.ok ? undefined : true}
            aria-describedby={hoursCheck.ok ? "escalate-hours-help" : "escalate-hours-error"}
            aria-label="Escalate after (hours)"
            inputMode="numeric"
            value={hours}
            onChange={(e) => {
              setHours(e.target.value);
              const r = parseHours(e.target.value);
              if (r.ok) edit({ escalateAfterHours: r.value });
            }}
            disabled={d}
          />
        </Field>
        {access.escalateAfterHours !== null && (
          <Field label="Escalate to roles">
            <div data-testid="escalation-picker">
              <RolePicker roles={i.roleOptions} value={access.escalationRoles} onChange={(v) => edit({ escalationRoles: v ?? [] })} aria-label="Escalate to roles" disabled={d} />
            </div>
          </Field>
        )}
      </div>
      <SaveHint snapshot={snapshot} />
    </fieldset>
  );
}
