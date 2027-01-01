import { auditWho, isE164, isPhoneEmail, otpMessage, phoneEmail } from './phone';

describe('[security] phone identity helpers', () => {
  it('accepts only E.164', () => {
    for (const ok of ['+919000000008', '+14155550123']) expect(isE164(ok)).toBe(true);
    for (const bad of ['9000000008', '+0123456789', '+12', '+91 90000 00008', '', null, 5]) expect(isE164(bad)).toBe(false);
  });
  it('derives a stable undeliverable address', () => {
    expect(phoneEmail('+919000000008')).toBe('p919000000008@phone.invalid');
    expect(isPhoneEmail('P919000000008@PHONE.INVALID')).toBe(true);
    expect(isPhoneEmail('a@example.com')).toBe(false);
  });
  it('puts the code in the message and nothing else secret', () => {
    expect(otpMessage('123456')).toMatch(/^123456 is your Opsloom code\./);
    expect(otpMessage('123456')).toContain('5 minutes');
  });
  it('audit names a phone invitee only by its last 4 digits', () => {
    expect(auditWho(phoneEmail('+919000000008'))).toBe('***0008');
    expect(auditWho('a@example.com')).toBe('a@example.com');
  });
});
