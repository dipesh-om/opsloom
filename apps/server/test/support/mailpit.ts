// Mailpit of the local stack (the identity mailer's SMTP sink). `MAILPIT_URL` overrides the default; each isolated stack
// has its own port (Track K's stack: 55524, see .claude/stacks/README.md).
const mailpitUrl = (): string => (process.env.MAILPIT_URL ?? 'http://127.0.0.1:55524').replace(/\/+$/, '');

export interface MailpitMessage {
  ID: string;
  Subject: string;
  To: { Address: string }[];
}

/**
 * Messages addressed to `email` (case-insensitive). Delivery is asynchronous, so when `expectAtLeast` is given the
 * search is retried for up to `timeoutMs` until that many have arrived.
 */
export async function mailpitMessagesTo(email: string, opts: { expectAtLeast?: number; timeoutMs?: number } = {}): Promise<MailpitMessage[]> {
  const want = opts.expectAtLeast ?? 1;
  const deadline = Date.now() + (opts.timeoutMs ?? 5000);
  for (;;) {
    const r = await fetch(`${mailpitUrl()}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}&limit=50`);
    if (!r.ok) throw new Error(`Mailpit search answered ${r.status}`);
    const body = (await r.json()) as { messages?: MailpitMessage[] };
    const found = (body.messages ?? []).filter((m) => m.To.some((t) => t.Address.toLowerCase() === email.toLowerCase()));
    if (found.length >= want || Date.now() > deadline) return found;
    await new Promise((res) => setTimeout(res, 250));
  }
}
