import { personOf } from './people';

describe('[tenancy] personOf', () => {
  const id = '11111111-1111-1111-1111-111111111111';
  it('keeps the phone and the email as they are', () => {
    expect(personOf({ id, email: 'a@example.test', phone_number: '+15550100001' })).toEqual({ id, phone: '+15550100001', email: 'a@example.test' });
  });
  it('writes an email-only person with no phone', () => {
    expect(personOf({ id, email: 'a@example.test', phone_number: null })).toEqual({ id, phone: null, email: 'a@example.test' });
  });
  it('writes the stand-in address of a phone-only person as the phone alone', () => {
    expect(personOf({ id, email: 'p15550100002@phone.invalid', phone_number: '+15550100002' })).toEqual({ id, phone: '+15550100002', email: null });
  });
  it('recovers the phone from the stand-in when the phone column is empty', () => {
    expect(personOf({ id, email: 'p15550100002@phone.invalid', phone_number: null })).toEqual({ id, phone: '+15550100002', email: null });
  });
  it('lower-cases the id', () => {
    expect(personOf({ id: id.toUpperCase(), email: 'a@example.test', phone_number: null }).id).toBe(id);
  });
});
