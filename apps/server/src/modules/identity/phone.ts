// CE-A1: phone numbers as identities. A phone-only account still has an `identity.users.email` (the column is NOT NULL and
// every invitation, join check and profile is keyed on it), so it gets a synthetic, undeliverable address derived from the
// number. The OTP proves control of the number, so that address is marked verified; nothing is ever mailed to it.

const E164 = /^\+[1-9]\d{6,14}$/;
/** RFC 6761 reserved TLD: it can never resolve, so no mail can reach, and no one can register, a real address like it. */
export const PHONE_EMAIL_DOMAIN = 'phone.invalid';
export const OTP_EXPIRES_IN_S = 5 * 60;
export const OTP_LENGTH = 6;

export const isE164 = (v: unknown): v is string => typeof v === 'string' && E164.test(v);

/** `+919000000008` → `p919000000008@phone.invalid`. */
export const phoneEmail = (e164: string): string => `p${e164.slice(1)}@${PHONE_EMAIL_DOMAIN}`;

/** True for a synthetic phone address (never mail it). */
export const isPhoneEmail = (email: string): boolean => email.toLowerCase().endsWith(`@${PHONE_EMAIL_DOMAIN}`);

/** The SMS body. Short, no link (nothing to phish), says how long it lives. */
export const otpMessage = (code: string): string => `${code} is your Opsloom code. It expires in ${OTP_EXPIRES_IN_S / 60} minutes. Do not share it.`;

/** What an audit row or log may say about an invitee: an email as is, a phone-only address as `***` and the last 4 digits. */
export const auditWho = (email: string): string => (isPhoneEmail(email) ? `***${email.slice(0, email.indexOf('@')).slice(-4)}` : email);

/** SMS cost guard: phone invitations per hour, per workspace and per inviter (an invitation text is paid for and goes to any number). */
export const PHONE_INVITES_PER_HOUR = { workspace: 50, caller: 20 } as const;
/** A phone invitation may be re-sent (texted again) at most once in this many minutes. */
export const PHONE_RESEND_GAP_MINUTES = 10;
