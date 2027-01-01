// The inbound webhook of a sync: its URL and the holder of the one-time secret. Pure.

/**
 * `POST /v1/inflow/webhooks/<syncId>` on the API. Built from the trusted API base (`NEXT_PUBLIC_PLATFORM_URL`) and the sync
 * id only, never from a value the server sends back, so a wrong or hostile `url` in a response cannot change what is shown.
 */
export function webhookUrlFor(apiBase: string | undefined, syncId: string): string | null {
  if (!apiBase) return null;
  return `${apiBase.replace(/\/+$/, "")}/v1/inflow/webhooks/${encodeURIComponent(syncId)}`;
}

/**
 * Holds the webhook secret for as long as it is on screen, and nowhere else (not the query cache, not a URL, not storage).
 * `begin()` is called before Generate or Rotate is sent and returns a ticket; the answer is stored only if no newer request
 * began and nothing cleared the holder since, so a late answer can never bring a secret back after Hide, unmount or a
 * selection change. The value is behind a closure: it is not a property, so serialising or enumerating the holder shows nothing.
 */
export function createSecretHolder() {
  let value: string | null = null;
  let epoch = 0;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((l) => l());
  return {
    begin(): number {
      epoch += 1;
      return epoch;
    },
    set(ticket: number, secret: string): boolean {
      if (ticket !== epoch) return false;
      value = secret;
      notify();
      return true;
    },
    get: (): string | null => value,
    clear(): void {
      epoch += 1;
      if (value === null) return;
      value = null;
      notify();
    },
    subscribe(l: () => void): () => void {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
}
