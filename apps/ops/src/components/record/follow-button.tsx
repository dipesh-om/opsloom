"use client";

import * as React from "react";
import { BellIcon, BellRingIcon } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RowDetailDTO } from "@wb/types";
import { collabErrorMessage } from "@wb/core/record/collab";
import { usePlatform } from "@wb/core/platform/react";
import { Button } from "@wb/ui/components/button";
import { useInvalidateRow } from "./collab-data";

/** Follow / Unfollow (`PUT` / `DELETE …/follow`). Reads `RowDetailDTO.following`; the label is "Following" while on. */
export function FollowButton({ tableId, rowId, following, detailKey, disabled = false }: { tableId: string; rowId: string; following: boolean; detailKey: readonly unknown[]; disabled?: boolean }) {
  const platform = usePlatform();
  const qc = useQueryClient();
  const invalidate = useInvalidateRow(tableId, rowId);
  const [error, setError] = React.useState<string | null>(null);
  const toggle = useMutation({
    mutationFn: (next: boolean) => {
      const path = `/v1/tables/${tableId}/rows/${rowId}/follow`;
      return next ? platform.put(path) : platform.del(path);
    },
    onMutate: (next) => {
      setError(null);
      qc.setQueryData<RowDetailDTO>(detailKey, (d) => (d ? { ...d, following: next } : d));
    },
    onError: (err) => setError(collabErrorMessage(err)),
    onSettled: () => void invalidate(),
  });
  return (
    <div className="flex items-center gap-2">
      <Button
        type="button"
        variant={following ? "secondary" : "outline"}
        size="sm"
        aria-pressed={following}
        title={following ? "Unfollow this record" : "Follow this record to be notified of activity"}
        disabled={disabled || toggle.isPending}
        onClick={() => toggle.mutate(!following)}
      >
        {following ? <BellRingIcon /> : <BellIcon />}
        {following ? "Following" : "Follow"}
      </Button>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </div>
  );
}
