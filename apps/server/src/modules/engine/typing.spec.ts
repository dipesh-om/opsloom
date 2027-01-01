import type { TypeSchema } from '@wb/types';
import { checkMapping, inferMappingSchema } from './typing';

describe('[types] mapping typing', () => {
  const src = { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: 'number', 'x-wb-type': 'number' }, vendor: { type: ['string','null'], 'x-wb-type': 'text' } } } as TypeSchema;
  test('checkMapping: number into a required number is assignable; nullable text into required text is not', () => {
    const target = { type: 'object', 'x-wb-type': 'object', properties: { total: { type: 'number', 'x-wb-type': 'number' }, name: { type: 'string', 'x-wb-type': 'text' } }, required: ['total', 'name'] } as TypeSchema;
    expect(checkMapping('emitter:e1', { total: '$.amount' }, src, target).filter((i) => i.path.endsWith('total'))).toEqual([]);
    expect(checkMapping('emitter:e1', { total: '$.amount', name: '$.vendor' }, src, target)[0].path).toBe('emitter:e1.name');
  });
  test('checkMapping: an unknown source path throws type_mismatch with the boundary', () =>
    expect(() => checkMapping('transition:go', { x: '$.missing' }, src, src)).toThrow(expect.objectContaining({ code: 'type_mismatch', details: expect.objectContaining({ boundary: 'transition:go' }) })));
  test('$.path takes the sub-schema; text templates are text; literals get their own schema; {} is the source', () => {
    expect(inferMappingSchema({ total: '$.amount', name: '$.vendor', label: 'Paid {{amount}}', n: 5, flag: true, s: 'x' }, src)).toEqual({
      type: 'object',
      'x-wb-type': 'object',
      properties: {
        total: { type: 'number', 'x-wb-type': 'number' },
        name: { type: ['string', 'null'], 'x-wb-type': 'text' },
        label: { type: 'string', 'x-wb-type': 'text' },
        n: { type: 'number', 'x-wb-type': 'number' },
        flag: { type: 'boolean', 'x-wb-type': 'boolean' },
        s: { type: 'string', 'x-wb-type': 'text' },
      },
      required: ['total', 'name', 'label', 'n', 'flag', 's'],
    });
    expect(inferMappingSchema({}, src)).toBe(src);
  });
  test('an exact {{path}} token keeps the sub-schema', () =>
    expect(inferMappingSchema({ a: '{{amount}}' }, src).properties?.a).toEqual({ type: 'number', 'x-wb-type': 'number' }));
  test('an unknown source path is a type_mismatch', () =>
    expect(() => inferMappingSchema({ x: '$.missing' }, src)).toThrow(expect.objectContaining({ code: 'type_mismatch' })));
  test('prototype members are not source paths; a __proto__ mapping key stays a property', () => {
    expect(() => inferMappingSchema({ x: '$.__proto__' }, src)).toThrow(expect.objectContaining({ code: 'type_mismatch' }));
    expect(() => inferMappingSchema({ x: '$.constructor' }, src)).toThrow(expect.objectContaining({ code: 'type_mismatch' }));
    const s = inferMappingSchema(JSON.parse('{"__proto__": "$.amount"}'), src);
    expect(Object.prototype.hasOwnProperty.call(s.properties, '__proto__')).toBe(true);
    expect(s.required).toEqual(['__proto__']);
  });
  test('the type_mismatch names the boundary and the mapping key', () => {
    let err: unknown;
    try {
      inferMappingSchema({ o: { x: '$.amount.deep' } }, src, 'emitter:e1');
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: 'type_mismatch', details: { boundary: 'emitter:e1', issues: [{ path: 'emitter:e1.o.x' }] } });
  });
});
