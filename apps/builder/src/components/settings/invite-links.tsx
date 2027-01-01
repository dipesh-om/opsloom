"use client";

// Shows invitation links. A link is a credential: it comes only from a create or resend result, is kept in the
// component state of whoever asked (never the query cache, storage or the URL), and is gone when the dialog closes.
import { AlertTriangleIcon, MailCheckIcon } from "lucide-react";
import { toast } from "sonner";
import type { CreateInvitationResultDTO } from "@wb/types";
import { CopyButton } from "@wb/ui/blocks/copy-button";

export function InviteResults({ results }: { results: readonly CreateInvitationResultDTO[] }) {
  return (
    <ul className="min-w-0 divide-y overflow-hidden rounded-md border" data-testid="invite-results">
      {results.map((r) => (
        <li key={r.invitation.id} className="flex items-center gap-2 px-3 py-2 text-sm" data-testid="invite-result">
          {r.emailSent ? <MailCheckIcon className="size-4 shrink-0 text-success" /> : <AlertTriangleIcon className="size-4 shrink-0 text-warning" />}
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{r.invitation.email}</p>
            <p className="truncate text-xs text-muted-foreground" data-testid="invite-status">
              {r.emailSent ? "Email sent" : "Email not sent: share the link yourself"}
            </p>
            <p className="truncate font-mono text-[11px] text-muted-foreground" data-testid="invite-link" title={r.link}>
              {r.link}
            </p>
          </div>
          <CopyButton text={r.link} label="Copy link" size="xs" className="shrink-0" onCopied={() => toast.success("Link copied")} />
        </li>
      ))}
    </ul>
  );
}
