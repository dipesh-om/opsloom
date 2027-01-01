"use client";

import type { RestartPolicy, StartPolicy } from "@wb/types";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Field } from "@wb/ui/blocks/field";

const START_LABELS: Record<StartPolicy, string> = {
  manual: "Manually",
  on_create: "When a record is created",
  on_condition: "When a condition is met",
};
const RESTART_LABELS: Record<RestartPolicy, string> = {
  never: "Never",
  when_final: "After it finishes",
};

/** The start and restart policy selectors shared by the add dialog and the binding rows. */
export function PolicySelects({
  startPolicy,
  restartPolicy,
  onStart,
  onRestart,
  idPrefix = "policy",
}: {
  startPolicy: StartPolicy;
  restartPolicy: RestartPolicy;
  onStart: (p: StartPolicy) => void;
  onRestart: (p: RestartPolicy) => void;
  idPrefix?: string;
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="Start policy" htmlFor={`${idPrefix}-start`}>
        <Select value={startPolicy} onValueChange={(v) => onStart(v as StartPolicy)}>
          <SelectTrigger id={`${idPrefix}-start`} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(START_LABELS) as StartPolicy[]).map((p) => (
              <SelectItem key={p} value={p}>
                {START_LABELS[p]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label="Restart policy" htmlFor={`${idPrefix}-restart`}>
        <Select value={restartPolicy} onValueChange={(v) => onRestart(v as RestartPolicy)}>
          <SelectTrigger id={`${idPrefix}-restart`} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(RESTART_LABELS) as RestartPolicy[]).map((p) => (
              <SelectItem key={p} value={p}>
                {RESTART_LABELS[p]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </div>
  );
}
