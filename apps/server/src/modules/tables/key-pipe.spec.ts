import { CreateModuleRequestSchema, CreateTableRequestSchema } from '@wb/types';
import { KeyedBodyPipe } from './key-pipe';

const catchErr = (f: () => unknown): { code?: string; message?: string } => {
  try {
    f();
  } catch (e) {
    return e as { code?: string; message?: string };
  }
  return {};
};

describe('[tables] KeyedBodyPipe', () => {
  const table = new KeyedBodyPipe(CreateTableRequestSchema, 'table');
  test('a malformed key is invalid_key', () => {
    expect(catchErr(() => table.transform({ key: 'Bad', name: 'N' })).code).toBe('invalid_key');
  });
  test('a reserved table key is validation_failed "select is reserved"', () => {
    const e = catchErr(() => table.transform({ key: 'select', name: 'N' }));
    expect(e.code).toBe('validation_failed');
    expect(e.message).toBe('select is reserved');
  });
  test('a module key may be a SQL word', () => {
    const mod = new KeyedBodyPipe(CreateModuleRequestSchema, 'module');
    expect(mod.transform({ key: 'select', name: 'N' })).toMatchObject({ key: 'select' });
  });
});
