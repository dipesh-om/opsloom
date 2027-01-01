// Mailpit helpers for e2e: read the mail the stack sent (invitation magic links). The origin comes from MAILPIT_URL
// (the 55324 default is only a fallback for the stock local stack). Read-only: nothing is deleted from the inbox.

export type MailMessage = { id: string; html: string; text: string };

export type MailpitOptions = {
  timeoutMs?: number;
  intervalMs?: number;
  /** Injected in tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Injected in tests; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
};

const origin = (env: Record<string, string | undefined>) => (env.MAILPIT_URL ?? 'http://127.0.0.1:55324').replace(/\/+$/, '');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The newest message addressed to `email`, polled until it arrives (default 30 s). Mailpit's `to:` search is a
 * substring match, so the recipient list is checked for the exact address.
 */
export async function latestMessageTo(email: string, opts: MailpitOptions = {}): Promise<MailMessage> {
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const base = origin(opts.env ?? process.env);
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  const wanted = email.toLowerCase();
  for (;;) {
    const res = await doFetch(`${base}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`);
    if (res.ok) {
      const body = (await res.json()) as { messages?: { ID: string; To?: { Address: string }[]; Created?: string }[] };
      const hits = (body.messages ?? []).filter((m) => (m.To ?? []).some((t) => t.Address.toLowerCase() === wanted));
      if (hits.length > 0) {
        hits.sort((a, b) => String(b.Created ?? '').localeCompare(String(a.Created ?? '')));
        const msg = await doFetch(`${base}/api/v1/message/${hits[0]!.ID}`);
        if (!msg.ok) throw new Error(`Mailpit message ${hits[0]!.ID}: HTTP ${msg.status}`);
        const m = (await msg.json()) as { ID: string; HTML?: string; Text?: string };
        return { id: m.ID, html: m.HTML ?? '', text: m.Text ?? '' };
      }
    }
    if (Date.now() >= deadline) throw new Error(`no mail to ${email} within ${opts.timeoutMs ?? 30_000} ms`);
    await sleep(opts.intervalMs ?? 500);
  }
}

/** The first `href` in `html` that starts with `origin` (HTML entities decoded). Throws when there is none. */
export function firstLink(html: string, origin: string): string {
  const base = origin.replace(/\/+$/, '');
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const href = m[1]!.replace(/&amp;/g, '&').replace(/&#x3D;/gi, '=').replace(/&#38;/g, '&');
    if (href === base || href.startsWith(`${base}/`) || href.startsWith(`${base}?`)) return href;
  }
  throw new Error(`no link to ${origin} in the message`);
}
