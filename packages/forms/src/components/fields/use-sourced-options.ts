"use client";

// Options fetched from an operation (rules.options_source) through the form runtime's executor.
// Inputs are rendered against the form scope; with `search_input`, the typed text goes into that input
// (debounced 300 ms). Results are cached 5 minutes per (workspace, operation, inputs) (React Query), so re-opening a
// picker or re-rendering doesn't call the API again. Every call is logged and rate-limited server-side (60/min).
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useDebounced } from "@wb/ui/hooks/use-debounced";
import type { OptionsSource } from "../../logic/types";
import { useFormRuntime } from "../form-runtime";
import { OPTIONS_CACHE_MS, SEARCH_DEBOUNCE_MS, sourcedInputs, sourcedOptions, sourcedOptionsKey, type SourcedOption } from "../runtime";

export function useSourcedOptions(
  src: OptionsSource | undefined,
  scope: unknown,
  { enabled, search }: { enabled: boolean; search: string },
): { options: SourcedOption[]; loading: boolean; error: string | null; refetch: () => void } {
  const rt = useFormRuntime();
  const debounced = useDebounced(search, SEARCH_DEBOUNCE_MS);
  const inputs = React.useMemo(() => {
    if (!src) return {};
    return sourcedInputs(src.inputs ?? {}, scope, src.search_input, debounced);
  }, [src, scope, debounced]);
  const query = useQuery({
    queryKey: sourcedOptionsKey(rt?.workspaceId ?? "", src?.operation ?? "", inputs),
    enabled: enabled && !!src?.operation && !!rt,
    staleTime: OPTIONS_CACHE_MS,
    retry: false,
    queryFn: async () => {
      const res = await rt!.execute({
        workspace_id: rt!.workspaceId,
        operation: src!.operation,
        inputs,
        ...(rt!.rowRef ? { row_ref: rt!.rowRef } : {}),
        context: "options",
      });
      if (!res.ok) throw new Error(res.error || "Couldn't load options");
      return sourcedOptions(src!, res.output);
    },
  });
  return {
    options: query.data ?? [],
    loading: query.isFetching,
    error: query.error ? (query.error as Error).message : null,
    refetch: () => void query.refetch(),
  };
}
