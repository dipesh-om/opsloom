"use client";

import * as React from "react";
import type { InflowSync } from "@wb/types";
import { CopyButton } from "@wb/ui/blocks/copy-button";
import { Button } from "@wb/ui/components/button";
import { createSecretHolder, webhookUrlFor } from "@/components/inflow/webhook";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { eyebrowClass } from "@wb/ui/lib/typography";

// NEXT_PUBLIC_* values are inlined at build time: literal property access only.
const PLATFORM_URL = process.env.NEXT_PUBLIC_PLATFORM_URL;

/**
 * The URL a source posts to, and the webhook secret. The server keeps the secret hashed (and in the vault for HMAC signing), so
 * it can only be seen right after Generate or Rotate: it is shown once with a copy button, held only in this component's memory
 * (`createSecretHolder`: not the query cache, not a URL, not storage, not the console, not a toast) and forgotten on Hide, on
 * unmount (another sync, another tab, leaving the page) and on reload. Generate uses a plain request, not a mutation, because the
 * mutation cache would keep the answer. A late answer that arrives after the secret was hidden or the panel left is dropped.
 *
 * INTERFACE GAP (02 §3/§5): `InflowSync` has no `hasSecret`, so the UI cannot say whether a secret already exists; Generate and
 * Rotate therefore always ask first and warn that callers using an existing secret will be refused. The response's `url` is
 * ignored: the address shown is built from the trusted API base and the sync id.
 */
export function WebhookPanel({ sync }: { sync: Pick<InflowSync, "id"> }) {
  const platform = usePlatform();
  const holder = React.useMemo(() => createSecretHolder(), []);
  const secret = React.useSyncExternalStore(holder.subscribe, holder.get, () => null);
  React.useEffect(() => () => holder.clear(), [holder]);
  const [busy, setBusy] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);
  const [generated, setGenerated] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const url = webhookUrlFor(PLATFORM_URL, sync.id);

  async function generate() {
    setBusy(true);
    setError(null);
    const ticket = holder.begin();
    try {
      const res = await platform.post<{ secret: string; url?: string }>(`/v1/inflow/syncs/${sync.id}/webhook-secret`);
      if (holder.set(ticket, res.secret)) {
        setGenerated(true);
        setConfirming(false);
      }
    } catch (e) {
      // The title only: an error never carries the secret, and nothing else is shown.
      setError(describeError(e).title);
    } finally {
      setBusy(false);
    }
  }

  const verb = generated ? "Rotate" : "Generate";
  return (
    <div className="space-y-2" data-testid="webhook-panel">
      <h4 className={eyebrowClass}>Webhook</h4>
      {url ? (
        <div className="flex items-center gap-1.5">
          <code data-testid="webhook-url" className="min-w-0 flex-1 font-mono text-xs break-all">
            POST {url}
          </code>
          <CopyButton size="xs" variant="ghost" text={url} label="Copy URL" />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">The API address is not configured, so the URL cannot be shown.</p>
      )}
      <p className="text-xs text-muted-foreground">
        Send one JSON object or a list of them. Sign the raw body with the secret and send <code className="font-mono">x-wb-signature: sha256=&lt;hex HMAC&gt;</code>, or send the secret itself as <code className="font-mono">x-wb-secret</code>. Add an{" "}
        <code className="font-mono">Idempotency-Key</code> header so a retry never imports twice.
      </p>
      {secret !== null ? (
        <div className="space-y-1" data-testid="webhook-secret">
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 rounded-sm bg-background px-1.5 py-1 font-mono text-xs break-all" data-testid="webhook-secret-value">
              {secret}
            </code>
            <CopyButton size="xs" variant="outline" text={secret} label="Copy secret" />
          </div>
          <p className="text-xs text-warning-foreground">Copy it now: it is shown only once and cannot be looked up again.</p>
          <Button type="button" size="xs" variant="ghost" onClick={() => holder.clear()}>
            Hide secret
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground" data-testid="secret-state">
            {generated ? "The secret is hidden and cannot be shown again." : "An existing secret is never shown. Generate one to get a secret you can copy."}
          </span>
          {!confirming ? (
            <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => setConfirming(true)}>
              {verb} secret
            </Button>
          ) : (
            <>
              <Button type="button" size="xs" variant="destructive" disabled={busy} onClick={() => void generate()}>
                Confirm {verb.toLowerCase()}
              </Button>
              <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
                Keep the current secret
              </Button>
              <span className="text-xs text-muted-foreground">If this sync already has a secret, callers using it will be refused.</span>
            </>
          )}
        </div>
      )}
      {error !== null && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
