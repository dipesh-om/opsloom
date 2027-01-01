import { z } from 'zod';

/** A workspace's own outgoing mail relay (A7 Email settings). The password is write-only: no response carries it. */
export const EmailSettingsSecurityEnum = z.enum(['tls', 'starttls', 'plain-local']);
export type EmailSettingsSecurity = z.infer<typeof EmailSettingsSecurityEnum>;
export const EmailSettingsPortEnum = z.union([z.literal(25), z.literal(465), z.literal(587), z.literal(2525)]);
/** What a test send can say about the relay: nothing from the transport's own text, which can carry credentials. */
export const EmailSettingsTestClassEnum = z.enum(['ok', 'auth_failed', 'unreachable', 'rejected']);
export type EmailSettingsTestClass = z.infer<typeof EmailSettingsTestClassEnum>;

export const EmailSettingsSchema = z.object({
  configured: z.boolean(),
  /** `workspace`: this workspace's relay; `deployment`: the platform's sender (its host is never shown); `none`: email cannot be sent. */
  source: z.enum(['workspace', 'deployment', 'none']),
  host: z.string().nullable(),
  port: z.number().int().nullable(),
  security: EmailSettingsSecurityEnum.nullable(),
  /** Masked (`AK•••`): enough to recognise it, never enough to use it. */
  username: z.string().nullable(),
  from: z.string().nullable(),
  hasPassword: z.boolean(),
  /** Moves whenever anything that goes into the connection moves (not on a test). */
  revision: z.number().int().nullable(),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
  lastTest: z.object({ at: z.string(), ok: z.boolean(), errorClass: EmailSettingsTestClassEnum }).nullable(),
});
export type EmailSettings = z.infer<typeof EmailSettingsSchema>;

const noControl = (s: string): boolean => !/[\u0000-\u001f\u007f]/.test(s);

/**
 * `username` omitted = keep, `null` = clear. `password` omitted = keep ONLY when host, port, username and security are all unchanged
 * (otherwise 422), `null` = clear. The server never connects on a save.
 */
export const EmailSettingsPutSchema = z.strictObject({
  host: z.string().trim().min(1).max(253),
  port: EmailSettingsPortEnum,
  security: EmailSettingsSecurityEnum,
  username: z.string().min(1).max(256).refine(noControl, 'no control characters').nullable().optional(),
  password: z.string().min(1).max(1024).refine(noControl, 'no control characters').nullable().optional(),
  from: z.string().trim().min(3).max(320),
});
export type EmailSettingsPut = z.infer<typeof EmailSettingsPutSchema>;
