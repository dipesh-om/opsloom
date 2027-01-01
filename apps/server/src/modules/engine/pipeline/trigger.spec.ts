import { PlatformError } from '../../../common/errors';
import { resolveTrigger } from './trigger';

const user = { kind: 'user' } as const;
const key = { kind: 'system', apiKeyId: 'k1' } as const;
const internal = { kind: 'system' } as const;

describe('[engine] resolveTrigger', () => {
  test('a user fires as a user and nothing else', () => {
    expect(resolveTrigger(user, undefined)).toBe('user');
    expect(resolveTrigger(user, 'user')).toBe('user');
    for (const t of ['automatic', 'signal', 'timer', 'fallback'] as const) expect(() => resolveTrigger(user, t)).toThrow(PlatformError);
  });

  test('a non-user actor names a trigger; effect is never one', () => {
    expect(resolveTrigger(internal, 'timer')).toBe('timer');
    expect(resolveTrigger(key, 'signal')).toBe('signal');
    expect(() => resolveTrigger(internal, 'effect')).toThrow(PlatformError);
  });
});
