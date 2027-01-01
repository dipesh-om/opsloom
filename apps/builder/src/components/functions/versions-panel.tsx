"use client";

import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import type { FunctionVersion } from "@wb/types";
import { relativeTime } from "@wb/core/format";

/** Every version of the function, newest first; "View" opens one (`?v=N`). Publishing and "New draft" are in the header. */
export function VersionsPanel({ versions, currentId, publishedId, onView }: {
  versions: FunctionVersion[];
  currentId: string;
  publishedId: string | null;
  onView: (version: number) => void;
}) {
  return (
    <ul className="divide-y rounded-md border" data-testid="versions-panel">
      {versions.map((v) => (
        <li key={v.id} data-testid="version-row" className="flex items-center gap-3 px-3 py-2 text-sm">
          <span className="w-10 font-mono">v{v.version}</span>
          <Badge variant={v.status === "published" ? "default" : "secondary"} className="rounded-sm px-1.5 font-normal">{v.status}</Badge>
          {v.id === publishedId && <span className="text-xs text-muted-foreground">live</span>}
          <span className="text-xs text-muted-foreground">{v.publishedAt ? `published ${relativeTime(v.publishedAt)}` : "not published"}</span>
          <span className="ml-auto">
            {v.id === currentId ? (
              <span className="text-xs text-muted-foreground">shown</span>
            ) : (
              <Button size="xs" variant="ghost" onClick={() => onView(v.version)}>View</Button>
            )}
          </span>
        </li>
      ))}
      {versions.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">No versions yet.</li>}
    </ul>
  );
}
