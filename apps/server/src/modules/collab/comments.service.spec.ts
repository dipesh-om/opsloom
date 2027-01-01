import { normalizeBody, codePointLength } from './comments.service';

describe('[collab] comment body normalization', () => {
  test('trims whitespace and zero-width characters', () => {
    expect(normalizeBody(' \n​ hi ‍')).toBe('hi');
    expect(normalizeBody('﻿‌ x ​‌‍﻿')).toBe('x');
  });
  test('whitespace-only and zero-width-only bodies become empty', () => {
    expect(normalizeBody(' \n\t​‌‍﻿ ')).toBe('');
  });
  test('keeps inner zero-width characters', () => {
    expect(normalizeBody(' a​b ')).toBe('a​b');
  });
  test('length counts code points, not UTF-16 units', () => {
    expect(codePointLength('\u{1F600}'.repeat(20000))).toBe(20000);
    expect('\u{1F600}'.repeat(20000).length).toBe(40000);
  });
});
