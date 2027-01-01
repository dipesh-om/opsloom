import { STATE_KIND_COLORS } from '@wb/types';
import { DONE, START } from './workflows.service';

describe('[engine] the default graph of a new workflow', () => {
  test('Start and Done carry their kind\'s colour, the same values the builder suggests', () => {
    expect(START).toMatchObject({ key: 'start', kind: 'initial', color: STATE_KIND_COLORS.initial });
    expect(DONE).toMatchObject({ key: 'done', kind: 'final', color: STATE_KIND_COLORS.final });
    expect([START.color, DONE.color]).toEqual(['#64748b', '#16a34a']);
  });
});
