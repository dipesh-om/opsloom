import { csvPinMatches } from './csv-messages';

describe('[inflow] csvPinMatches (CE-M6: a replaced upload is refused)', () => {
  const info = { size: 10, generation: 'g2' };
  it('accepts a cursor with no pin (from before the pin)', () => expect(csvPinMatches({}, info)).toBe(true));
  it('accepts the same generation and size', () => expect(csvPinMatches({ generation: 'g2', size: 10 }, info)).toBe(true));
  it('refuses another generation of the same size', () => expect(csvPinMatches({ generation: 'g1', size: 10 }, info)).toBe(false));
  it('refuses another size', () => expect(csvPinMatches({ generation: 'g2', size: 11 }, info)).toBe(false));
  it('compares the size alone when the store has no generation', () => {
    expect(csvPinMatches({ generation: null, size: 10 }, { size: 10, generation: null })).toBe(true);
    expect(csvPinMatches({ generation: null, size: 10 }, { size: 12, generation: null })).toBe(false);
  });
  it('refuses a pinned generation when the store no longer reports one', () => expect(csvPinMatches({ generation: 'g1', size: 10 }, { size: 10, generation: null })).toBe(false));
});
