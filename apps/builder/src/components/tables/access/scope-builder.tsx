"use client";

import * as React from "react";
import type { JsonLogic } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { ConditionEditor, type ConditionPath } from "@wb/ui/blocks/condition-editor";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { accessErrorText } from "@/components/access/errors";

type Preset = { key: string; label: string; scope: JsonLogic | null };

/**
 * Which rows an action applies to: presets and a condition over `paths`. The draft is local; Save asks the server,
 * and a refusal (`scope_not_compilable`, `unknown_attribute`, anything else) is shown under the editor with the
 * draft kept: nothing is marked saved until the server accepts it.
 */
export function ScopeBuilder({
  title,
  initial,
  fields,
  refs,
  presets,
  allowCustomPath,
  onSave,
  onClose,
}: {
  title: string;
  initial: JsonLogic | null;
  fields: ConditionPath[];
  refs: ConditionPath[];
  presets: Preset[];
  allowCustomPath?: boolean;
  onSave: (scope: JsonLogic | null) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = React.useState<JsonLogic | null>(initial);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await onSave(draft);
      onClose();
    } catch (e) {
      setError(accessErrorText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-2xl" data-testid="scope-builder">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Choose which records this applies to. Leave it empty for all records.</DialogDescription>
        </DialogHeader>
        <ConditionEditor
          value={draft}
          onChange={(v) => {
            setDraft((v ?? null) as JsonLogic | null);
            setError(null);
          }}
          fields={fields}
          refs={refs}
          allowCustomPath={allowCustomPath}
          presets={presets.map((p) => ({ label: p.label, value: p.scope }))}
          emptyText="All records."
        />
        {error && (
          <p role="alert" data-testid="scope-error" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" onClick={save} disabled={saving}>
            Save scope
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
