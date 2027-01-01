// The cell-level leak check of the masked export spec (access_masked_export.int-spec.ts): a random id may contain a secret's
// digits by chance, but a secret in any other column, a value that is not an id in an id column, or a ragged row must fail. Pure, no DB.
import { cellsLeaking, expectNoSecretInCells, UUID_CELL } from '../support/csv-leak';

const HEAD = ['ID', 'PRICE', 'COST', 'NOTE', 'WHO'];
const SECRETS = ['600', '400'];
const CHECK = { pinned: { ID: /^XPO-\d{4}$/ }, generated: { WHO: UUID_CELL } };
const BULLETS = '•••';
const UUID_600 = '1b2c3d4e-0000-4e21-ae21-600333e9e471';
const ok = (over: Partial<Record<(typeof HEAD)[number], string>> = {}): string[] => HEAD.map((h, i) => over[h] ?? ['XPO-0002', '1000', BULLETS, 'ok', 'aaaaaaaa-0000-4000-8000-000000000001'][i]!);

describe('[security] [access] the export leak check over parsed cells', () => {
  test('a clean export passes, and a random UUID containing 600 or 400 in the generated column passes', () => {
    const rows = [HEAD, ok({ WHO: UUID_600 }), ok({ ID: 'XPO-0003', WHO: 'aaaa4000-0000-4000-8000-000000000000' })];
    expect(cellsLeaking(rows, SECRETS, CHECK)).toEqual([]);
    expect(() => expectNoSecretInCells(rows, SECRETS, CHECK)).not.toThrow();
  });

  test.each([
    ['PRICE', 'x600y'],
    ['COST', 'x600y'],
    ['NOTE', 'x600y'],
    ['COST', '400'],
  ])('mutant: a secret placed in the %s column fails and names the column', (col, val) => {
    expect(() => expectNoSecretInCells([HEAD, ok({ [col]: val })], SECRETS, CHECK)).toThrow(new RegExp(`column ${col}`));
  });

  test('mutant "skip the row": WHO holds a UUID with 600 AND PRICE is 600 -> still fails (the row is never skipped as a whole)', () => {
    const rows = [HEAD, ok({ WHO: UUID_600, PRICE: '600' })];
    const found = cellsLeaking(rows, SECRETS, CHECK);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/column PRICE/);
  });

  test('mutant: a non-UUID value in the generated WHO column fails, so a secret cannot hide there', () => {
    expect(() => expectNoSecretInCells([HEAD, ok({ WHO: 'PERSON-SECRET-7788' })], SECRETS, CHECK)).toThrow(/column WHO.*does not match/);
    expect(() => expectNoSecretInCells([HEAD, ok({ WHO: '600' })], SECRETS, CHECK)).toThrow(/column WHO/);
  });

  test('mutant: a value that is not a row code in the pinned ID column fails, and the ID cell is still scanned', () => {
    expect(() => expectNoSecretInCells([HEAD, ok({ ID: 'secret-600' })], SECRETS, CHECK)).toThrow(/column ID.*does not match/);
    expect(cellsLeaking([HEAD, ok({ ID: 'XPO-0600' })], SECRETS, CHECK)).toEqual([expect.stringMatching(/column ID.*contains "600"/)]);
  });

  test('mutant: a ragged row fails, short or long (a shifted column cannot hide a leak)', () => {
    expect(() => expectNoSecretInCells([HEAD, ok().slice(0, 4)], SECRETS, CHECK)).toThrow(/has 4 cells, the header has 5/);
    expect(() => expectNoSecretInCells([HEAD, [...ok(), 'extra']], SECRETS, CHECK)).toThrow(/has 6 cells, the header has 5/);
  });

  test('a secret in a header cell of a scanned column fails', () => {
    expect(() => expectNoSecretInCells([['ID', 'COST 400'], ['XPO-0001', 'x']], SECRETS, { pinned: { ID: /^XPO-\d{4}$/ } })).toThrow(/column COST 400/);
  });

  test('a pattern for a column that is not in the header is an error, never a silent no-op', () => {
    expect(() => cellsLeaking([HEAD, ok()], SECRETS, { generated: { MISSING: UUID_CELL } })).toThrow(/not in the header/);
  });
});
