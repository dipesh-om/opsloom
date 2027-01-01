import { makesTask } from './tasks.service';

describe('[engine] a run makes a task only through a transition that is not optional (wb#995)', () => {
  test('no transitions, only optional ones, one ordinary one', () => {
    expect(makesTask([])).toBe(false);
    expect(makesTask([{ optional: true }])).toBe(false);
    expect(makesTask([{ optional: true }, { optional: true }])).toBe(false);
    expect(makesTask([{ optional: false }])).toBe(true);
    expect(makesTask([{ optional: true }, { optional: false }])).toBe(true);
  });
});
