import { PlatformError } from '../../../common/errors';
import { checkUpsertKeyState } from './upsert-key';

const fail = (unique: boolean, indexStatus: string | null): PlatformError => {
  try {
    checkUpsertKeyState({ columnKey: 'ext_id', unique, indexStatus });
  } catch (e) {
    return e as PlatformError;
  }
  throw new Error('did not throw');
};

describe('[inflow] upsert key readiness (Rev 7b F10)', () => {
  test('unique + ready passes', () => expect(() => checkUpsertKeyState({ columnKey: 'ext_id', unique: true, indexStatus: 'ready' })).not.toThrow());
  test.each(['pending', 'building', 'failed', null])('unique but index_status %s → 409 upsert_key_not_ready with details', (st) => {
    const e = fail(true, st);
    expect(e.code).toBe('upsert_key_not_ready');
    expect(e.status).toBe(409);
    expect(e.details).toEqual({ columnKey: 'ext_id', unique: true, indexStatus: st });
  });
  test('not unique → 409 upsert_key_not_ready', () => {
    expect(fail(false, 'ready')).toMatchObject({ code: 'upsert_key_not_ready', details: { unique: false } });
  });
});
