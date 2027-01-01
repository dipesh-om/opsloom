"use client";

import type { TableDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { useWorkspace } from "@/lib/workspace";
import { parseSubject } from "./view-as";
import { ViewAsBar } from "./view-as-bar";
import { ViewAsPreview } from "./view-as-preview";
import { useMembers, useRoles } from "@wb/core/table-grid/use-table-query";

/**
 * The "View as…" screen of a table: picker bar plus the preview. `raw` is the `?as=` value; an invalid one shows the
 * bar and no preview. Read-only: nothing here writes (only GETs, and the reading POST …/explain in the preview).
 */
export function ViewAsView({ table, raw, onChange, onClose }: { table: TableDTO; raw: string | null; onChange: (as: string | null) => void; onClose: () => void }) {
  const { wsId } = useWorkspace();
  const roles = useRoles(wsId);
  const members = useMembers(wsId);
  const subject = parseSubject(raw);
  const nameOf = (id: string) => members.data?.find((m) => m.userId === id)?.fullName || members.data?.find((m) => m.userId === id)?.email;
  return (
    <div className="space-y-4" data-testid="view-as-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ViewAsBar
          roles={roles.data ?? []}
          members={members.data ?? []}
          subject={subject}
          onChange={(s) => onChange(s ? ("roleKey" in s ? `role:${s.roleKey}` : `user:${s.userId}`) : null)}
        />
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          Exit view as
        </Button>
      </div>
      {subject ? (
        <ViewAsPreview key={raw} table={table} subject={subject} nameOf={nameOf} roleName={subject && "roleKey" in subject ? roles.data?.find((r) => r.key === subject.roleKey)?.name : undefined} />
      ) : (
        <p className="text-sm text-muted-foreground">{raw ? "That isn't a role or member to preview. Pick one above." : "Pick a role or a member to see the table as they do."}</p>
      )}
    </div>
  );
}
