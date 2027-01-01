import { reasonLeaksValue } from './unmask.service';

describe('[security] [access] reasonLeaksValue', () => {
  test.each([
    ['whole value', 'Q7-ALPHA-90210', 'see Q7-ALPHA-90210 please', true],
    ['case-insensitive', 'Q7-ALPHA-90210', 'see q7-alpha-90210', true],
    ['alphanumeric form', 'Q7-ALPHA-90210', 'ref q7alpha90210', true],
    ['digit form of a phone', '+91 90000 00008', 'called 919000000008 today', true],
    ['last four of a long value', 'Q7-ALPHA-90210', 'ends in 0210', true],
    ['canonical number', 123456, 'amount is 123456', true],
    ['a short value is not checked', 'ab', 'checking the ab entry', false],
    ['a 4 to 5 char value is checked whole, not by suffix', 'abcd1', 'only bcd1 here', false],
    ['an unrelated reason', 'Q7-ALPHA-90210', 'customer asked for a verification', false],
    ['null', null, 'anything goes here', false],
  ])('%s', (_n, value, reason, leaks) => {
    expect(reasonLeaksValue(reason as string, value as never)).toBe(leaks);
  });
});
