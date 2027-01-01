/** The invite token of a `next` that is an invite link (`/invite/<64 hex>`, on this or the other app's origin), else null. */
export function inviteTokenOf(next?: string | null): string | null {
  const m = /^(?:https?:\/\/[^/]+)?\/invite\/([0-9a-f]{64})\/?(?:[?#].*)?$/i.exec(next ?? "");
  return m ? m[1].toLowerCase() : null;
}
