"use client";

import * as React from "react";
import { ArchiveIcon, ArchiveRestoreIcon, PlusIcon, XIcon } from "lucide-react";
import type { SelectOption } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Field } from "@wb/ui/blocks/field";
import { cn } from "@wb/ui/lib/utils";
import { suggestKey } from "@/lib/keys";

/**
 * Edits the choices of a select column. A new option's value follows its label until the value is typed over;
 * the values in `lockedValues` (already stored on the column) can't be renamed, only removed.
 */
export function OptionsEditor({
  choices,
  onChange,
  lockedValues = [],
  error,
}: {
  choices: SelectOption[];
  onChange: (choices: SelectOption[]) => void;
  lockedValues?: string[];
  error?: string;
}) {
  // Rows whose value was typed by hand, by position (kept in step with `choices` on remove).
  const [manual, setManual] = React.useState<boolean[]>([]);
  const set = (i: number, patch: Partial<SelectOption>) => onChange(choices.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <Field label="Options" error={error}>
      <div className="space-y-1.5">
        {choices.map((c, i) => {
          const locked = lockedValues.includes(c.value);
          return (
            <div key={i} className={cn("flex items-center gap-1.5", c.archived && "rounded-md bg-muted/50")}>
              <Input
                aria-label={`Option ${i + 1} label`}
                placeholder="Label"
                value={c.label}
                onChange={(e) => {
                  const label = e.target.value;
                  set(i, locked || manual[i] ? { label } : { label, value: label.trim() ? suggestKey(label) : "" });
                }}
              />
              <Input
                aria-label={`Option ${i + 1} value`}
                placeholder="Value"
                className="font-mono"
                value={c.value}
                disabled={locked}
                onChange={(e) => {
                  setManual((m) => Object.assign([...m], { [i]: true }));
                  set(i, { value: e.target.value });
                }}
              />
              {c.archived && <span className="shrink-0 text-xs font-medium text-muted-foreground">Retired</span>}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`${c.archived ? "Restore" : "Retire"} option ${c.label || i + 1}`}
                title={c.archived ? "Retired: hidden from new picks. Click to restore." : "Retire: hide from new picks, keep existing values"}
                onClick={() => set(i, { archived: c.archived ? undefined : true })}
              >
                {c.archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove option ${i + 1}`}
                onClick={() => {
                  setManual((m) => m.filter((_, j) => j !== i));
                  onChange(choices.filter((_, j) => j !== i));
                }}
              >
                <XIcon />
              </Button>
            </div>
          );
        })}
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...choices, { value: "", label: "" }])}>
          <PlusIcon /> Add option
        </Button>
      </div>
    </Field>
  );
}
