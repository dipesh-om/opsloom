"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { COLUMN_KEY_RE, type CreateTableRequest, type ModuleDTO, type TableDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Field } from "@wb/ui/blocks/field";
import { describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";

/** Adds a table to `module`, then opens its designer on the Columns tab. */
export function AddTableDialog({ module, open, onOpenChange }: { module: ModuleDTO; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <AddTableForm module={module} onCancel={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function AddTableForm({ module, onCancel }: { module: ModuleDTO; onCancel: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const router = useRouter();
  const { wsId, base } = useWorkspace();
  const [name, setName] = React.useState("");
  const [key, setKey] = React.useState("");
  const [keyEdited, setKeyEdited] = React.useState(false);
  const shownKey = keyEdited ? key : name.trim() ? suggestKey(name) : "";
  const keyValid = COLUMN_KEY_RE.test(shownKey);

  const create = useMutation({
    mutationFn: () => platform.post<TableDTO>(`/v1/modules/${module.id}/tables`, { key: shownKey, name: name.trim() } satisfies CreateTableRequest),
    onSuccess: async (table) => {
      await queryClient.invalidateQueries({ queryKey: qk.modules(wsId) });
      router.push(`${base}/tables/${table.id}?tab=columns`);
    },
  });
  const canSubmit = name.trim() !== "" && keyValid && !create.isPending;

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) create.mutate();
      }}
    >
      <DialogHeader>
        <DialogTitle>Add table</DialogTitle>
        <DialogDescription>New table in {module.name}. You&apos;ll add its columns next.</DialogDescription>
      </DialogHeader>
      <Field label="Name" htmlFor="table-name">
        <Input id="table-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field
        label="Key"
        htmlFor="table-key"
        help="Lowercase letters, digits and underscores; can't be changed later."
        error={shownKey && !keyValid ? "That key is invalid" : create.error ? describeError(create.error).title : undefined}
      >
        <Input
          id="table-key"
          value={shownKey}
          onChange={(e) => {
            setKey(e.target.value);
            setKeyEdited(true);
          }}
        />
      </Field>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          Add table
        </Button>
      </DialogFooter>
    </form>
  );
}
