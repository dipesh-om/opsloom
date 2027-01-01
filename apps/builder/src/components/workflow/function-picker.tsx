"use client";

import { useQuery } from "@tanstack/react-query";
import type { FunctionDefinition, FunctionRef } from "@wb/types";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";

/**
 * Picks a workspace function. The result is a `FunctionRef` with `versionId: null`: the server pins the published
 * version when the workflow is published. Bindings are cleared when the function changes (they can't be edited here yet); only published functions are offered, since only they can be published with the workflow.
 */
export function FunctionPicker({
  ws,
  value,
  onChange,
  disabled,
  label = "Function",
}: {
  ws: string;
  value: FunctionRef | null;
  onChange: (ref: FunctionRef) => void;
  disabled?: boolean;
  /** The accessible name of the control. */
  label?: string;
}) {
  const platform = usePlatform();
  const functions = useQuery({ queryKey: qk.functions(ws), queryFn: () => platform.get<FunctionDefinition[]>(`/v1/workspaces/${ws}/functions`), retry: false });
  const current = value?.functionId ?? "";
  const list = (functions.data ?? []).filter((f) => (!f.archivedAt && f.publishedVersionId) || f.id === current);
  return (
    <Select value={current} disabled={disabled} onValueChange={(id) => onChange({ functionId: id, versionId: null, bindings: id === current ? (value?.bindings ?? []) : [] })}>
      <SelectTrigger className="w-full" aria-label={label}>
        <SelectValue placeholder={functions.isLoading ? "Loading…" : "Pick a function"} />
      </SelectTrigger>
      <SelectContent>
        {list.map((f) => (
          <SelectItem key={f.id} value={f.id}>
            {f.name}
            {!f.publishedVersionId && " (not published)"}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
