"use client";

import { useQuery } from "@tanstack/react-query";
import type { ConnectorDTO, IntegrationOperation } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { splitOperation } from "../pipeline-forms";

/** The workspace's connectors, and the operations of the connector named by `operation` (`"connector.operation"`). */
export function useOperationInfo(operation: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const connectors = useQuery({ queryKey: qk.connectors(wsId), queryFn: () => platform.get<ConnectorDTO[]>(`/v1/workspaces/${wsId}/connectors`), retry: false });
  const parts = splitOperation(operation);
  const connector = (connectors.data ?? []).find((c) => c.key === parts.connector) ?? null;
  const operations = useQuery({
    queryKey: qk.operations(connector?.id ?? ""),
    enabled: !!connector,
    queryFn: () => platform.get<IntegrationOperation[]>(`/v1/connectors/${connector!.id}/operations`),
    retry: false,
  });
  const current = (operations.data ?? []).find((o) => o.key === parts.operation) ?? null;
  return { connectors: connectors.data ?? [], connector, operations: operations.data ?? [], current, isLoading: connectors.isLoading || operations.isLoading, failed: connectors.isError };
}

/** Two pickers: a connector, then one of its operations. Produces `"connector.operation"` ("" until both are picked). */
export function OperationPicker({ value, onChange, disabled, error, label = "" }: { value: string; onChange: (operation: string, readOnly?: boolean) => void; disabled?: boolean; error?: string; label?: string }) {
  const info = useOperationInfo(value);
  const parts = splitOperation(value);
  const prefix = label ? `${label} ` : "";
  return (
    <div className="grid grid-cols-2 gap-2">
      <Field label="Connector">
        <Select value={parts.connector} disabled={disabled} onValueChange={(c) => onChange(c === parts.connector ? value : `${c}.`, undefined)}>
          <SelectTrigger className="w-full" aria-label={`${prefix}Connector`}>
            <SelectValue placeholder={info.isLoading ? "Loading…" : "Pick a connector"} />
          </SelectTrigger>
          <SelectContent>
            {info.connectors.map((c) => (
              <SelectItem key={c.id} value={c.key}>
                {c.name}
              </SelectItem>
            ))}
            {parts.connector !== "" && !info.connector && !info.isLoading && <SelectItem value={parts.connector}>{parts.connector} (missing)</SelectItem>}
          </SelectContent>
        </Select>
      </Field>
      <Field label="Operation" error={error}>
        <Select value={parts.operation} disabled={disabled || !info.connector} onValueChange={(o) => onChange(`${parts.connector}.${o}`, info.operations.find((x) => x.key === o)?.readOnly)}>
          <SelectTrigger className="w-full" aria-label={`${prefix}Operation`}>
            <SelectValue placeholder="Pick an operation" />
          </SelectTrigger>
          <SelectContent>
            {info.operations.map((o) => (
              <SelectItem key={o.id} value={o.key}>
                {o.name}
              </SelectItem>
            ))}
            {parts.operation !== "" && !info.current && !info.isLoading && info.connector && <SelectItem value={parts.operation}>{parts.operation} (missing)</SelectItem>}
          </SelectContent>
        </Select>
      </Field>
    </div>
  );
}
