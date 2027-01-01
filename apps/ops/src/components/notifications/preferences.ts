import { PlatformHttpError, type TemplateChannel, type UserNotificationPreferences, type UserNotificationPreferencesPut } from "@wb/types";

export type PrefRow = { purpose: string; channel: TemplateChannel };

const CHANNEL_ORDER: TemplateChannel[] = ["email", "sms", "whatsapp"];
export const CHANNEL_LABEL: Record<TemplateChannel, string> = { email: "Email", sms: "SMS", whatsapp: "WhatsApp" };

const key = (r: PrefRow) => `${r.purpose}\u0000${r.channel}`;

/** `order.created` becomes "Order created". */
export const purposeLabel = (purpose: string): string => {
  const s = purpose.replace(/[._]+/g, " ").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/** The set of (purpose, channel) the member has opted out of. */
export const optedOut = (view: UserNotificationPreferences): Set<string> =>
  new Set(view.preferences.filter((p) => !p.enabled).map(key));

export const isOn = (view: UserNotificationPreferences, row: PrefRow): boolean => !optedOut(view).has(key(row));

/** One row per purpose in the catalog, with its channels in a fixed order. */
export const catalogRows = (view: UserNotificationPreferences): { purpose: string; channels: TemplateChannel[] }[] =>
  [...view.catalog]
    .sort((a, b) => a.purpose.localeCompare(b.purpose))
    .map((c) => ({ purpose: c.purpose, channels: CHANNEL_ORDER.filter((ch) => c.channels.includes(ch)) }));

/** Only the toggles that differ from the saved view: `false` opts out, `null` removes the opt-out. `null` when nothing changed. */
export const changesBody = (view: UserNotificationPreferences, wanted: Map<string, boolean>): UserNotificationPreferencesPut | null => {
  const saved = optedOut(view);
  const preferences: UserNotificationPreferencesPut["preferences"] = [];
  for (const [k, on] of wanted) {
    if (on === !saved.has(k)) continue;
    const [purpose, channel] = k.split("\u0000") as [string, TemplateChannel];
    preferences.push({ purpose, channel, enabled: on ? null : false });
  }
  return preferences.length ? { preferences } : null;
};

export const toggleKey = key;

/** Plain-text reason for a failed save. */
export const saveMessage = (e: unknown): string => {
  if (!(e instanceof PlatformHttpError)) return "Could not save your preferences. Try again.";
  if (e.status === 429) {
    const s = (e.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    if (typeof s === "number" && s > 0) {
      const m = Math.ceil(s / 60);
      return `You have changed your preferences too often. Try again in ${m <= 1 ? "a minute" : `${m} minutes`}.`;
    }
    return "You have changed your preferences too often. Try again later.";
  }
  if (e.status === 403) return "These preferences cannot be changed with this kind of access.";
  if (e.status === 422) return "Some of these messages cannot be switched off.";
  return "Could not save your preferences. Try again.";
};

/** After a save: drop the draft entries that were sent, keep any edit made since (so a toggle during the save is not wiped). */
export const withoutSent = (draft: Map<string, boolean>, sent: UserNotificationPreferencesPut): Map<string, boolean> => {
  const next = new Map(draft);
  for (const p of sent.preferences) {
    const k = toggleKey(p);
    if (next.get(k) === (p.enabled !== false)) next.delete(k);
  }
  return next;
};
