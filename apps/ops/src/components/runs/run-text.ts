/** Plain-language text for the run view: no raw keys, enums, ids or JSON. */

/** "approve_request" / "approveRequest" → "Approve request". */
export function humanizeKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}

const ACTOR_LABEL: Record<string, string> = { workflow: "Workflow", inflow: "Inflow", system: "System" };

/** Who did it: a member's name, the system actor, or "Someone" when the member is unknown. Never an id. */
export function actorText(kind: string, name: string | undefined): string {
  if (kind === "user") return name ?? "Someone";
  return ACTOR_LABEL[kind] ?? humanizeKey(kind);
}

export type ContextValue = { text: string; href?: string };

const MAX_TEXT = 500;
const cap = (t: string): string => (t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A context value as text, plus a map link for a location. */
export function contextValue(v: unknown): ContextValue {
  if (v === null || v === undefined || v === "") return { text: "—" };
  if (typeof v === "boolean") return { text: v ? "Yes" : "No" };
  if (typeof v === "string" || typeof v === "number") return { text: cap(String(v)) };
  if (isObj(v)) {
    const lat = num(v.lat ?? v.latitude);
    const lng = num(v.lng ?? v.lon ?? v.longitude);
    if (lat !== null && lng !== null) {
      return { text: `${lat.toFixed(5)}, ${lng.toFixed(5)}`, href: `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}` };
    }
  }
  if (Array.isArray(v) && v.every((x) => x === null || ["string", "number", "boolean"].includes(typeof x))) {
    return { text: cap(v.map((x) => contextValue(x).text).join(", ")) || "—" };
  }
  return { text: cap(JSON.stringify(v)) };
}
