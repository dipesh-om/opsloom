import { PlatformError } from '../../../common/errors';
import { adoptionRace } from './adopt-run.service';

const pgError = (code: string): Error => Object.assign(new Error('pg'), { code, severity: 'ERROR' });

describe('[engine] adoptionRace', () => {
  test.each(['23505', '40P01'])('%s becomes the retryable adoption_race conflict naming the item', (code) => {
    const e = adoptionRace(pgError(code), 3);
    expect(e).toBeInstanceOf(PlatformError);
    expect((e as PlatformError).code).toBe('conflict');
    expect((e as PlatformError).details).toEqual({ reason: 'adoption_race', items: [{ index: 3, reason: 'adoption_conflict' }] });
  });
  test.each([pgError('23503'), new Error('x'), 'boom'])('anything else is left to propagate', (err) => {
    expect(adoptionRace(err, 0)).toBeNull();
  });
});
