"use client";

import { useQuery } from "@tanstack/react-query";
import type { LinkOnDelete, ModuleDTO } from "@wb/types";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Field } from "@wb/ui/blocks/field";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";

const ON_DELETE: { value: LinkOnDelete; label: string }[] = [
  { value: "restrict", label: "Block the deletion" },
  { value: "set_null", label: "Clear the link" },
  { value: "cascade", label: "Delete this record too" },
];

/** Target table and on-delete behaviour of a link column. */
export function LinkSettings({
  tableId,
  linkTableId,
  linkOnDelete,
  onChange,
  errors,
}: {
  tableId: string;
  linkTableId: string | null;
  linkOnDelete: LinkOnDelete | null;
  onChange: (v: { linkTableId: string | null; linkOnDelete: LinkOnDelete | null }) => void;
  errors: Record<string, string>;
}) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const modules = useQuery({ queryKey: qk.modules(wsId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`) });
  const groups = (modules.data ?? []).filter((m) => m.tables.length > 0);
  return (
    <div className="space-y-3">
      <Field label="Linked table" htmlFor="link-table" error={errors.linkTableId}>
        <Select value={linkTableId ?? ""} onValueChange={(v) => onChange({ linkTableId: v, linkOnDelete })}>
          <SelectTrigger id="link-table" className="w-full">
            <SelectValue placeholder={modules.isPending ? "Loading…" : "Choose a table"} />
          </SelectTrigger>
          <SelectContent>
            {groups.flatMap((m) => m.tables.map((t) => (
              <SelectItem key={t.id} value={t.id}>
                {t.name}
                {t.id === tableId ? " (this table)" : ""}
              </SelectItem>
            )))}
          </SelectContent>
        </Select>
      </Field>
      <Field label="When the linked record is deleted" htmlFor="link-on-delete" error={errors.linkOnDelete}>
        <Select value={linkOnDelete ?? "restrict"} onValueChange={(v) => onChange({ linkTableId, linkOnDelete: v as LinkOnDelete })}>
          <SelectTrigger id="link-on-delete" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ON_DELETE.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </div>
  );
}
