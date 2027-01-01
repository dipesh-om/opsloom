import { gateFiles } from './export-common';

// #962: the length of a function's code has its own check and message; it is not "an id or personal value".
const refused = (code: string): string => {
  try {
    gateFiles(new Map([['functions/seat_check/index.js', code]]));
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

const code = (n: number): string => '// a plain comment line\n'.repeat(Math.ceil(n / 23)).slice(0, n);

describe('[platform] gateFiles on function code', () => {
  it('code over 10,000 characters is refused for its length, naming the count and the limit', () => {
    const msg = refused(code(10_002));
    expect(msg).toContain('functions/seat_check/index.js');
    expect(msg).toContain('function code is 10002 characters; the limit is 10,000');
    expect(msg).not.toContain('id or personal value');
  });
  it('code of exactly 10,000 characters passes', () => {
    expect(refused(code(10_000))).toBe('');
  });
  it('an id in short code is still refused as an id or personal value', () => {
    expect(refused('const id = "0190aaaa-0000-7000-8000-000000000001";')).toContain('id or personal value');
  });
});
