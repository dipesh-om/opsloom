/**
 * The number a text may go to, as E.164, or null. Every text is paid for, so only Indian mobiles are allowed: +91 and ten digits
 * starting 6 to 9, which leaves out landline, toll-free and premium numbers. Separators and a `0` after `+91` are dropped, so each spelling is one account and one limit.
 * shortcut: India only, written as one pattern; use libphonenumber and a per-deployment country list when a second country is needed.
 */
export function smsPhone(v: string): string | null {
  const s = v.replace(/[\s().-]/g, '').replace(/^\+910(?=\d{10}$)/, '+91');
  return /^\+91[6-9]\d{9}$/.test(s) ? s : null;
}
