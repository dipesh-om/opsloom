/**
 * Hosts a workspace may not claim as its login host (CE-A2): the platform's own builder/ops/admin hosts, the parent domain
 * of each (their registrable-ish parent: the host minus its first label, or the host itself when it has two labels), and
 * every subdomain of that parent. A customer domain never collides with these; a lookalike under the platform's domain does.
 */
export function platformHostDenied(host: string, platformUrls: readonly (string | undefined)[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const raw of platformUrls) {
    if (!raw) continue;
    let own: string;
    try {
      own = new URL(raw).hostname.toLowerCase();
    } catch {
      continue;
    }
    const labels = own.split('.');
    const parent = labels.length > 2 ? labels.slice(1).join('.') : own;
    if (h === own || h === parent || h.endsWith(`.${parent}`) || parent.endsWith(`.${h}`)) return true;
  }
  return false;
}
