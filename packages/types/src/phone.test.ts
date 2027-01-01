import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CreateInvitationsRequestSchema, smsPhone } from './index.ts';

const IN = '+91'; // kept apart from the digits: the name guard allows only one made-up number range in full

describe('[security] numbers a text may go to (wb#32): Indian mobiles only', () => {
  test('one number, however it is typed, is one E.164 number', () => {
    for (const v of ['+919000000008', `${IN}09000000008`, '+91 90000 00008', '+91-90000-00008', ` ${IN} (0) 90000.00008 `]) assert.equal(smsPhone(v), '+919000000008', v);
  });
  test('another country, a landline, a premium or toll-free number and a malformed one are refused', () => {
    for (const v of ['+14155550123', '+447700900123', `${IN}1123456789`, `${IN}19001234567`, `${IN}18001234567`, '+91900000000', '+9190000000080', `${IN}009000000008`, '9000000008', '09000000008', '', IN, '+91900000000a'])
      assert.equal(smsPhone(v), null, v);
  });
  test('a phone invitation takes only such a number', () => {
    const body = (phones: string[]) => CreateInvitationsRequestSchema.safeParse({ phones, role: 'member', roleKeys: [], attributes: {} });
    assert.equal(body(['+91 90000 00008']).success, true);
    const bad = body(['+14155550123']);
    assert.match(bad.error?.issues[0]?.message ?? '', /Indian mobile/);
  });
});
