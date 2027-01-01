import { extractVariables, renderTemplate } from './template-render';

describe('[integrations] template placeholders', () => {
  it('extracts each distinct {{name}} from subject and body, in first-seen order', () => {
    expect(extractVariables('Hi {{ name }}', 'Order {{order_id}} for {{name}}')).toEqual(['name', 'order_id']);
  });

  it('refuses a malformed or unsupported placeholder', () => {
    for (const bad of ['{{Name}}', '{{ a b }}', '{{}}', '{{ x', '{{#if x}}', '{{{x}}}', '{{a.b}}', '{{1x}}'])
      expect(() => extractVariables(null, bad)).toThrow(/placeholder/);
  });

  it('a lone brace pair or single braces are plain text', () => {
    expect(extractVariables(null, 'json {"a": 1} and } {')).toEqual([]);
  });
});

describe('[integrations] renderTemplate', () => {
  const base = { channel: 'sms' as const, subject: null, body: 'Hi {{name}}, code {{ code }}', variables: ['name', 'code'] };

  it('substitutes strings, numbers and booleans', () => {
    expect(renderTemplate(base, { name: 'Asha', code: 42 }).body).toBe('Hi Asha, code 42');
    expect(renderTemplate({ ...base, body: '{{a}}', variables: ['a'] }, { a: false }).body).toBe('false');
  });

  it('is single pass: a value containing {{x}} is not expanded again', () => {
    expect(renderTemplate({ ...base, body: '{{name}} {{code}}' }, { name: '{{code}}', code: 'z' }).body).toBe('{{code}} z');
  });

  it('lists every missing variable', () => {
    expect.assertions(2);
    try {
      renderTemplate(base, {});
    } catch (e) {
      expect((e as { code: string }).code).toBe('validation_failed');
      expect(JSON.stringify((e as { details: unknown }).details)).toContain('name');
    }
  });

  it('ignores variables the template does not declare', () => {
    expect(renderTemplate(base, { name: 'a', code: 'b', extra: 'c' }).body).toBe('Hi a, code b');
  });

  it('rejects a subject that picks up a line break, and an email without a subject', () => {
    const em = { channel: 'email' as const, subject: 'Hello {{name}}', body: 'b', variables: ['name'] };
    expect(() => renderTemplate(em, { name: 'a\r\nBcc: x@y.z' })).toThrow(/line break|control/);
    expect(renderTemplate(em, { name: 'a' }).subject).toBe('Hello a');
    expect(() => renderTemplate({ ...em, subject: null }, { name: 'a' })).toThrow(/subject/);
  });

  it('caps the rendered body per channel', () => {
    expect(() => renderTemplate({ ...base, body: '{{name}}', variables: ['name'] }, { name: 'x'.repeat(1601) })).toThrow(/1600/);
    expect(renderTemplate({ ...base, body: '{{name}}', variables: ['name'] }, { name: 'x'.repeat(1600) }).body).toHaveLength(1600);
  });

  it('stops as soon as the running length passes the cap, before building the full string (600 MB if it did)', () => {
    const many = { channel: 'sms' as const, subject: null, body: '{{a}}'.repeat(10000), variables: ['a'] };
    expect(() => renderTemplate(many, { a: 'x'.repeat(60000) })).toThrow(/1600/);
  });

  it('refuses a variable value over 65536 characters and a rendered subject over 998', () => {
    const em = { channel: 'email' as const, subject: 'S {{a}}', body: 'b', variables: ['a'] };
    expect(() => renderTemplate(em, { a: 'x'.repeat(65537) })).toThrow();
    expect(() => renderTemplate(em, { a: 'x'.repeat(1000) })).toThrow(/998/);
    expect(renderTemplate(em, { a: 'x'.repeat(990) }).subject).toHaveLength(992);
  });
});
