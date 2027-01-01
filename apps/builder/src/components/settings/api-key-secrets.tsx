"use client";

// Shows a key and its signing secret ONCE. They come only from a create or rotate result, live in the state of the dialog that
// asked (never the query cache, storage or the URL) and are gone when it closes; the server keeps only a hash and a sealed copy.
import { KeyRoundIcon, TriangleAlertIcon } from "lucide-react";
import { toast } from "sonner";
import { CopyButton } from "@wb/ui/blocks/copy-button";

export type RevealedSecret = { label: string; value: string };

export function ApiKeySecrets({ secrets }: { secrets: readonly RevealedSecret[] }) {
  return (
    <div className="min-w-0 space-y-3" data-testid="api-key-secrets">
      <p role="alert" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground">
        <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span>Copy {secrets.length === 1 ? "this secret" : "these secrets"} now. {secrets.length === 1 ? "It is" : "They are"} shown once and cannot be shown again; if lost, create a new key or rotate the signing secret.</span>
      </p>
      <ul className="min-w-0 divide-y overflow-hidden rounded-md border">
        {secrets.map((s) => (
          <li key={s.label} className="flex items-center gap-2 px-3 py-2 text-sm">
            <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-muted-foreground">{s.label}</p>
              <p className="break-all font-mono text-xs" data-testid="api-key-secret" data-label={s.label}>
                {s.value}
              </p>
            </div>
            <CopyButton text={s.value} label="Copy" size="xs" className="shrink-0" title={`Copy ${s.label.toLowerCase()}`} onCopied={() => toast.success(`${s.label} copied`)} />
          </li>
        ))}
      </ul>
    </div>
  );
}
