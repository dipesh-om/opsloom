"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { COLUMN_KEY_RE, type CreateModuleRequest, type ModuleDTO, type UpdateModuleRequest } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@wb/ui/components/radio-group";
import { namedIconElement } from "@wb/core/shell/icons";
import { Field } from "@wb/ui/blocks/field";
import { describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { appearancePatch, iconLabel, isOfferedColour, isOfferedIcon, moduleIconChoices, MODULE_COLOURS } from "./module-appearance";

/** Create a module (`module` undefined) or edit one (name, icon, colour). The key is set once, at creation. */
export function ModuleDialog({ module, open, onOpenChange }: { module?: ModuleDTO; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        {/* Mounted only while open, so every opening starts from a clean form. */}
        <ModuleForm module={module} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ModuleForm({ module, onDone }: { module?: ModuleDTO; onDone: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const [name, setName] = React.useState(module?.name ?? "");
  const [key, setKey] = React.useState("");
  const [keyEdited, setKeyEdited] = React.useState(false);
  const shownKey = keyEdited ? key : name.trim() ? suggestKey(name) : "";
  const keyValid = COLUMN_KEY_RE.test(shownKey);
  const before = { icon: module?.icon ?? null, color: module?.color ?? null };
  const [icon, setIcon] = React.useState<string | null>(before.icon);
  const [color, setColor] = React.useState<string | null>(before.color);

  const save = useMutation({
    mutationFn: () =>
      module
        ? platform.patch<ModuleDTO>(`/v1/modules/${module.id}`, { name: name.trim(), ...appearancePatch(before, { icon, color }) } satisfies UpdateModuleRequest)
        : platform.post<ModuleDTO>(
            `/v1/workspaces/${wsId}/modules`,
            { key: shownKey, name: name.trim(), ...(icon ? { icon } : {}), ...(color ? { color } : {}) } satisfies CreateModuleRequest,
          ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: qk.modules(wsId) });
      onDone();
    },
  });
  const canSubmit = name.trim() !== "" && (module !== undefined || keyValid) && !save.isPending;

  return (
    <form
      className="contents"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) save.mutate();
      }}
    >
      <DialogHeader>
        <DialogTitle>{module ? "Edit module" : "New module"}</DialogTitle>
        <DialogDescription>{module ? "The key stays the same." : "A module groups related tables."}</DialogDescription>
      </DialogHeader>
      {/* Header and footer stay put; only this body scrolls (DESIGN.md, Dialog / sheet). */}
      <DialogBody className="flex flex-col gap-4">
      <Field label="Name" htmlFor="module-name">
        <Input id="module-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      {!module && (
        <Field
          label="Key"
          htmlFor="module-key"
          help="Lowercase letters, digits and underscores; can't be changed later."
          error={shownKey && !keyValid ? "That key is invalid" : save.error ? describeError(save.error).title : undefined}
        >
          <Input
            id="module-key"
            value={shownKey}
            onChange={(e) => {
              setKey(e.target.value);
              setKeyEdited(true);
            }}
          />
        </Field>
      )}
      <Choice legend="Icon" custom={icon !== null && !isOfferedIcon(icon)} value={icon && isOfferedIcon(icon) ? icon : ""} onChange={(v) => setIcon(v || null)}>
        {moduleIconChoices().map((n) => (
          <ChoiceItem key={n} value={n} label={iconLabel(n)}>
            {namedIconElement(n, "size-4")}
          </ChoiceItem>
        ))}
      </Choice>
      <Choice legend="Colour" custom={color !== null && !isOfferedColour(color)} value={color && isOfferedColour(color) ? color : ""} onChange={(v) => setColor(v || null)}>
        {MODULE_COLOURS.map((c, i) => (
          <ChoiceItem key={c} value={c} label={`Category ${i + 1}`}>
            <span aria-hidden className="size-4 rounded-full" style={{ background: c }} />
          </ChoiceItem>
        ))}
      </Choice>
      {module && save.error && <p className="text-sm text-destructive">{describeError(save.error).title}</p>}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          {module ? "Save" : "Create module"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Radio values that stand for "no value" and "a stored value the picker does not offer" (no item has the second, so nothing is selected). */
const DEFAULT = "__default__";
const CUSTOM = "__custom__";

/** A radio group with a "Default" choice; a stored value the picker does not offer shows as "Current: custom" with nothing selected. */
function Choice({ legend, value, custom, onChange, children }: { legend: string; value: string; custom: boolean; onChange: (v: string) => void; children: React.ReactNode }) {
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-sm font-medium">{legend}</legend>
      <RadioGroup aria-label={legend} value={custom ? CUSTOM : value || DEFAULT} onValueChange={(v) => onChange(v === DEFAULT ? "" : v)} className="flex flex-wrap gap-2">
        <ChoiceItem value={DEFAULT} label="Default" id={`${legend}-default`} />
        {children}
      </RadioGroup>
      {custom && <p className="text-xs text-muted-foreground">Current: custom</p>}
    </fieldset>
  );
}

function ChoiceItem({ value, label, id, children }: { value: string; label: string; id?: string; children?: React.ReactNode }) {
  const itemId = id ?? `choice-${label}`;
  return (
    <div className="flex items-center gap-1.5 rounded-md border px-2 py-1 pointer-coarse:min-h-11">
      {/* 24 px: the page audit counts a radio under 24 px as a small target. */}
      <RadioGroupItem value={value} id={itemId} aria-label={label} className="size-6" />
      <Label htmlFor={itemId} className="flex items-center gap-1.5 text-xs font-normal">
        {children}
        {label}
      </Label>
    </div>
  );
}
