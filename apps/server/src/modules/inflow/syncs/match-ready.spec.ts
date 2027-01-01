import { PlatformError } from '../../../common/errors';
import { checkMatchColumnState } from './match-ready';

describe('[inflow] match column readiness at run start', () => {
  test('a unique column with a ready index passes', () => {
    expect(() => checkMatchColumnState({ columnKey: 'reference', unique: true, indexStatus: 'ready' })).not.toThrow();
  });

  test('a column that is no longer unique is match_column_not_ready', () => {
    try {
      checkMatchColumnState({ columnKey: 'reference', unique: false, indexStatus: null });
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect(e).toMatchObject({ code: 'match_column_not_ready', message: 'The match column "reference" is not unique.', details: { columnKey: 'reference', unique: false } });
    }
  });

  test('an index that is building or failed is match_column_not_ready, naming the status', () => {
    for (const indexStatus of ['building', 'failed']) {
      expect(() => checkMatchColumnState({ columnKey: 'reference', unique: true, indexStatus })).toThrow(`The unique index on "reference" is not ready (${indexStatus}).`);
    }
  });
});
