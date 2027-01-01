# Phone + OTP sign-in (CE-A1)

A member can sign in with a phone number and a texted code, with no mailbox. Better Auth's `phoneNumber` plugin runs under
`/v1/auth/phone-number/*`; the code is delivered by the channel sender port (`CHANNEL_SENDER`, CE-I1).

## Flow
1. `POST /v1/auth/phone-number/send-otp {phoneNumber}` (an Indian mobile, `+91` and ten digits).
2. `POST /v1/auth/phone-number/verify {phoneNumber, code}` → session cookie, then `/v1/auth/token` as for any sign-in.
   A **new** account needs the invitation's token in `x-invite-token`; an existing account does not.

## Rules
- **Code:** 6 digits, valid 5 minutes, spent by the check that accepts it (the check and the spend are one transaction, so two
  concurrent verifies cannot both pass). Only an HMAC of it (server secret + per-code salt + number) is stored, in
  `identity.phone_otps`, compared in constant time. There is no fixed or test code. Better Auth's own code table is not used.
- **Limits per number, across codes and client IPs:** 3 tries per code; 5 failures in total lock the number for 15 minutes;
  at most 3 codes per 15 minutes. A locked or over-limit number is answered as if it had been texted and is texted nothing.
- **What an outsider can learn:** `send-otp` answers the same `200 {"message":"code sent"}` for every Indian mobile number and
  replies before the SMS goes out. `verify` answers one `400 INVALID_OTP` for a wrong, expired, spent, locked or unknown code.
  Any other number is a 400 (decided by the number alone). No SMS channel at all is a `503 sms_unavailable` for every number.
- **Accepted risk, lockout:** the 15-minute lock is per number, so someone who knows an invited member's number can keep it locked
  (5 bad guesses per 15 minutes) and the member must wait. Keying the lock on IP + number would let a distributed guesser keep
  guessing, which is worse for an account takeover; the lock never discloses anything. Revisit if abuse shows up.
- **Closed routes:** the plugin's `request-password-reset`, `reset-password` and `sign-in/phone-number` answer 404, and
  `verify` refuses `updatePhoneNumber` / `disableSession`: a phone account has no password and a number is never linked to a
  signed-in account.
- **Fail closed:** production default `NoSender` (or `CHANNEL_SENDER` unset) texts nothing. `CHANNEL_SENDER=log` (never in
  production) uses the log mock, which never logs the code.
- **Rate limit:** `/phone-number/*` is also 10 per minute per client IP (`RATE_LIMITED_PATHS`).
- **Sign-up is by invitation only,** as for email: an account is created only for a number whose own pending invitation token is
  sent, and the synthetic address is accepted only on that path (e-mail sign-up and e-mail invitations refuse `@phone.invalid`).
- **Assurance:** a phone sign-in is an aal1 session, even for an account with two-factor on (as a magic link is). A phone-only
  member can enrol TOTP and then needs aal2 for the sensitive actions that require it.

## Phone-only members
`identity.users.email` stays NOT NULL, so a phone-only account uses a synthetic, undeliverable address
`p<digits>@phone.invalid` (`identity/phone.ts`), marked verified because the code proves the number. Nothing is ever mailed to it
(magic link, verification and reset are skipped). Invite one with
`POST /v1/workspaces/:ws/invitations {"phones": ["+91…"], "emails": [], …}` (at least one of the two; both count towards the
50 cap). The invitation is stored under the synthetic address, so join, list and revoke work unchanged, and the link is **texted**
instead of mailed, once per link (the text is keyed on the link, so a retry never texts twice). The invitation DTO's `email` shows the synthetic address (ops UI should render it as the number: follow-up for L5).

## SMS cost guards
A phone invitation is a paid text to any number. Every text, a create or a resend, counts in one hourly budget: at most 50 per
workspace and 20 per inviter (`429 rate_limited`), checked under a per-workspace advisory lock so parallel requests cannot each
spend the whole budget. A phone invitation can also be re-sent only once per 10 minutes. The audit rows name the invitee as `***` plus the last 4 digits.

Texts go to **Indian mobile numbers only** (`smsPhone` in `packages/types/src/phone.ts`): `+91` and ten digits starting 6 to 9, which also
leaves out landline, toll-free and premium numbers. Any other number is refused before a lookup or a text: `send-otp` answers
`400 invalid_phone_number`, an invitation `422`, and the sender port refuses every other SMS (a notification, a template) as
`invalid_message`. WhatsApp and the numbers of accounts that are never texted (an import, a workspace move) keep the plain E.164 check.
Spaces, dashes, dots, brackets and a `0` after `+91` are dropped first, so each way of typing a number is one account, one invitation and one limit.
To allow another country, change `smsPhone`.

## Schema
`identity.phone_otps` is new. `identity.users` gains `phone_number` (unique, E.164 check) and `phone_number_verified`; `identity.phone_invited(text)` lets the
auth role ask the one question it needs about invitations. Edited in `0001_baseline.sql` (v3 has no migrations).
