import { buildMultipart } from './multipart';

describe('[integrations] buildMultipart', () => {
  test('keeps every byte of a file and frames the parts with a random boundary', () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_v, i) => i));
    const { body, contentType } = buildMultipart({ a: 'x' }, [{ field: 'image', filename: 'p.png', mime: 'image/png', bytes }]);
    const boundary = /boundary=(.+)$/.exec(contentType)![1]!;
    expect(body.includes(bytes)).toBe(true);
    expect(body.toString('latin1').endsWith(`--${boundary}--\r\n`)).toBe(true);
    expect(buildMultipart({}, []).contentType).not.toBe(contentType);
  });
  test('refuses names that could break out of their header', () => {
    const f = { field: 'image', filename: 'p.png', mime: 'image/png', bytes: Buffer.alloc(1) };
    expect(() => buildMultipart({}, [{ ...f, filename: 'a"\r\nX: y' }])).toThrow(/filename/);
    expect(() => buildMultipart({ 'a"b': '1' }, [f])).toThrow(/field/);
    expect(() => buildMultipart({}, [{ ...f, mime: 'image/png\r\nX: y' }])).toThrow(/content type/);
  });
});
