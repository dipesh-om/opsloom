import type { AccessLevel } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { hiddenColumnError, withStateHidden } from './predicate-columns';

const base: Record<string, AccessLevel> = { a: 'edit', secret: 'edit', gone: 'hidden', calc: 'read' };

describe('[access] [security] predicate-columns', () => {
  it('lowers the state-hidden keys to hidden without touching the input', () => {
    const cols = withStateHidden(base, new Set(['secret', 'calc']));
    expect(cols).toEqual({ a: 'edit', secret: 'hidden', gone: 'hidden', calc: 'hidden' });
    expect(base.secret).toBe('edit');
  });

  it('returns the same map when nothing is state-hidden', () => {
    expect(withStateHidden(base, new Set())).toBe(base);
  });

  it('answers a state-hidden column with reason state_lock', () => {
    const cols = withStateHidden(base, new Set(['secret']));
    const e = hiddenColumnError(cols, 'secret', { path: [0, 1] });
    expect(e).toBeInstanceOf(PlatformError);
    expect(e.code).toBe('hidden_column');
    expect(e.details).toEqual({ column: 'secret', reason: 'state_lock', path: [0, 1] });
  });

  it('answers a table-level hidden column with no reason, even if a state hides it too', () => {
    const cols = withStateHidden(base, new Set(['gone']));
    expect(hiddenColumnError(cols, 'gone').details).toEqual({ column: 'gone' });
  });

  it('gives an unrelated hidden key no reason', () => {
    const cols = withStateHidden(base, new Set(['secret']));
    expect(hiddenColumnError(cols, 'zzz').details).toEqual({ column: 'zzz' });
  });
});
