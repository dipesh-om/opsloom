import { z } from 'zod';
import { TemplateChannelEnum } from './notification-templates.ts';

/**
 * Purposes a preference can never switch off: a one-time code, a login or verification message (magic link, email verification), a password reset, a second factor. A purpose
 * is one of these when it equals an entry or starts with `<entry>.` (`otp.phone`). `enqueue` ignores preferences for them and
 * the preferences API refuses to disable them.
 */
/** Keep in sync with the `notification_preferences_security_check` CHECK in db/migrations/0001_init.sql. */
export const SECURITY_PURPOSES = ['otp', 'login', 'verification', 'password_reset', 'magic_link', 'verify_email', 'email_verification', 'reset_password', 'mfa'] as const;
export const isSecurityPurpose = (purpose: string): boolean => SECURITY_PURPOSES.some((p) => purpose === p || purpose.startsWith(`${p}.`));

/**
 * CE-I1: per-role notification preferences. A row says whether members holding `roleKey` (a base role `owner`/`admin`/`member`
 * or a workspace role key) receive `purpose` messages on `channel`. No row means enabled. A message to a user is suppressed
 * (recorded as a `skipped` delivery) only when EVERY role the user holds (base role and role keys) has a disabled row for it; a role without a row counts as enabled.
 */
export const NotificationPreferenceSchema = z.object({
  roleKey: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
  purpose: z.string().regex(/^[a-z][a-z0-9_.]{0,39}$/),
  channel: TemplateChannelEnum,
  enabled: z.boolean(),
});
export type NotificationPreference = z.infer<typeof NotificationPreferenceSchema>;

/** `enabled: null` removes the row (back to the default, enabled). */
export const NotificationPreferencesPutSchema = z.strictObject({
  preferences: z.array(NotificationPreferenceSchema.extend({ enabled: z.boolean().nullable() }).strict()).min(1).max(200),
});
export type NotificationPreferencesPut = z.infer<typeof NotificationPreferencesPutSchema>;

export const NotificationPreferencesSchema = z.array(NotificationPreferenceSchema);

/**
 * SP1-06c: a member's own opt-outs. A row with `enabled: false` stops `purpose` messages on `channel` to that member (recorded as a
 * `skipped` delivery); no row means no opt-out. A member can only narrow what the workspace's role defaults allow: `enabled: true`
 * (or `null`) removes the row and never turns on what a role default switched off. Security purposes cannot be switched off.
 */
export const UserNotificationPreferenceSchema = z.object({
  purpose: z.string().regex(/^[a-z][a-z0-9_.]{0,39}$/),
  channel: TemplateChannelEnum,
  enabled: z.boolean(),
});
export type UserNotificationPreference = z.infer<typeof UserNotificationPreferenceSchema>;

export const UserNotificationPreferencesPutSchema = z.strictObject({
  preferences: z.array(UserNotificationPreferenceSchema.extend({ enabled: z.boolean().nullable() }).strict()).min(1).max(100),
});
export type UserNotificationPreferencesPut = z.infer<typeof UserNotificationPreferencesPutSchema>;

/**
 * What `GET|PUT .../me/notification-preferences` answers: the caller's opt-outs, and the catalog of non-security purposes this workspace has
 * sent (or the caller has already opted out of), each with the channels it went out on, for a settings screen to list. A purpose that has never
 * been sent is not in the catalog; security purposes never are.
 */
export const UserNotificationPreferencesSchema = z.object({
  preferences: z.array(UserNotificationPreferenceSchema),
  catalog: z.array(z.object({ purpose: z.string(), channels: z.array(TemplateChannelEnum) })),
});
export type UserNotificationPreferences = z.infer<typeof UserNotificationPreferencesSchema>;
