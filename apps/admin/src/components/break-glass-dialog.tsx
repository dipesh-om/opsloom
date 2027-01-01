"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { AccessGrantDTOSchema } from "@wb/types";
import { toast } from "sonner";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Field } from "@wb/ui/blocks/field";
import { usePlatform } from "@wb/core/platform/react";
import { validDuration } from "@/lib/jobs";
import { formatDateTime } from "@/lib/format";
import { ReasonConfirmDialog } from "./reason-confirm-dialog";

/**
 * Request a break-glass (read-only, time-boxed) grant on one workspace: reason (10+ characters, audited), duration
 * 15 to 240 minutes, an optional ticket, and an opt-in request for hidden columns that the workspace owner must approve.
 * The new grant's expiry is shown in the success toast; the grants table and the workspace tab refresh.
 */
export function BreakGlassDialog({
  open,
  onOpenChange,
  workspaceId,
  workspaceSlug,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  workspaceSlug: string;
}) {
  const client = usePlatform();
  const router = useRouter();
  const qc = useQueryClient();
  const [minutes, setMinutes] = React.useState("60");
  const [ticket, setTicket] = React.useState("");
  const [includeHidden, setIncludeHidden] = React.useState(false);
  // start from the defaults each time the dialog opens
  const [wasOpen, setWasOpen] = React.useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setMinutes("60");
      setTicket("");
      setIncludeHidden(false);
    }
  }
  const n = Number(minutes);
  const valid = validDuration(minutes);

  return (
    <ReasonConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Request break-glass access to ${workspaceSlug}`}
      description="Read-only support access for a limited time. The workspace owner and admins are notified."
      confirmLabel="Request access"
      extraValid={valid}
      onConfirm={async ({ reason }) => {
        const grant = await client.post<unknown>(`/v1/platform/workspaces/${workspaceId}/access-grants`, {
          reason,
          durationMinutes: n,
          includeHidden,
          ...(ticket.trim() ? { ticket: ticket.trim() } : {}),
        });
        const expires = AccessGrantDTOSchema.safeParse(grant);
        toast.success(expires.success ? `Break-glass access granted until ${formatDateTime(expires.data.expiresAt)}` : "Break-glass access granted");
        await qc.invalidateQueries({ queryKey: ["platform", "/v1/platform/access-grants"] });
        router.refresh();
      }}
    >
      <Field label="Duration (minutes)" htmlFor="bg-minutes" help="15 to 240." required>
        <Input id="bg-minutes" type="number" min={15} max={240} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
      </Field>
      <Field label="Ticket (optional)" htmlFor="bg-ticket">
        <Input id="bg-ticket" maxLength={120} value={ticket} onChange={(e) => setTicket(e.target.value)} />
      </Field>
      <div className="flex items-center gap-2">
        <Checkbox id="bg-hidden" checked={includeHidden} onCheckedChange={(c) => setIncludeHidden(c === true)} />
        <Label htmlFor="bg-hidden" className="text-sm font-normal">
          Include hidden columns (needs the workspace owner&apos;s approval)
        </Label>
      </div>
    </ReasonConfirmDialog>
  );
}
