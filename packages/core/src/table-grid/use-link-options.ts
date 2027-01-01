"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ModuleDTO, TableDTO } from "@wb/types";
import { usePlatform } from "../platform/react";
import { useFormsKit } from "./forms-kit";
import { tk } from "./keys";

/**
 * The link-field search for a form this package renders (the take-action dialog, the bulk shared form): rows of the target table
 * through the platform, as the person filling the form. A form given no `linkOptions` disables every link field in it.
 */
export function useLinkOptions(workspaceId?: string) {
  const { makeLinkOptions } = useFormsKit();
  const platform = usePlatform();
  const qc = useQueryClient();
  return React.useMemo(
    () =>
      makeLinkOptions(
        (path, query) => platform.get(path, query),
        (id) => qc.fetchQuery({ queryKey: tk.table(id), queryFn: () => platform.get<TableDTO>(`/v1/tables/${id}`), staleTime: 60_000 }),
        // a link field names its target by table key when it is not bound to a column: the key is looked up in the workspace's modules (the sidebar's own list and cache)
        workspaceId
          ? async () =>
              (await qc.fetchQuery({ queryKey: tk.modules(workspaceId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${workspaceId}/modules`), staleTime: 60_000 })).flatMap((m) => m.tables)
          : undefined,
      ),
    [makeLinkOptions, platform, qc, workspaceId],
  );
}
