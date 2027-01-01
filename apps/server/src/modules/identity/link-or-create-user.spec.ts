import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type QueryResult } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { linkOrCreateUser, linkOrCreateUsers, personKeyFor, type LinkResult } from './link-or-create-user';

const WS = '11111111-1111-4111-8111-111111111111';

/** A Kysely handle whose driver answers each query with the next of `rows` and records the parameters it was given. */
function fakeTx(rows: Array<{ outcome: string; user_id: string | null; matched_by: string | null }>) {
  const calls: unknown[][] = [];
  const connection = {
    executeQuery: async <R>(q: { parameters: readonly unknown[] }): Promise<QueryResult<R>> => {
      calls.push([...q.parameters]);
      return { rows: [rows.shift()] as R[] };
    },
    streamQuery: async function* () {},
  };
  const tx = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createDriver: () => ({
        init: async () => {},
        acquireConnection: async () => connection,
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        releaseConnection: async () => {},
        destroy: async () => {},
      }),
    },
  });
  return { tx, calls };
}

describe('[security] linkOrCreateUser: the person key', () => {
  it('refuses a person with neither phone nor email as no_key', () => {
    expect(personKeyFor({})).toEqual({ refused: 'no_key' });
    expect(personKeyFor({ name: 'Someone' })).toEqual({ refused: 'no_key' });
    expect(personKeyFor({ phone: '', email: '  ' })).toEqual({ refused: 'no_key' });
  });
  it('refuses a phone that is not E.164 as bad_phone', () => {
    for (const phone of ['9000000008', '+0123456789', '+12', '+91 90000 00008']) expect(personKeyFor({ phone })).toEqual({ refused: 'bad_phone' });
  });
  it('refuses an email that is not an address as bad_email', () => {
    for (const email of ['nobody', 'a@b', 'a b@c.d']) expect(personKeyFor({ email })).toEqual({ refused: 'bad_email' });
  });
  it('turns the phone-only stand-in address into the phone alone', () => {
    expect(personKeyFor({ email: 'p919000000008@phone.invalid', name: 'N' })).toEqual({ phone: '+919000000008', email: null, name: 'N' });
    expect(personKeyFor({ email: 'P919000000008@PHONE.INVALID' })).toEqual({ phone: '+919000000008', email: null, name: '' });
  });
  it('keeps an explicit phone and drops the stand-in when both are given', () => {
    expect(personKeyFor({ phone: '+14155550123', email: 'p919000000008@phone.invalid' })).toEqual({ phone: '+14155550123', email: null, name: '' });
  });
  it('refuses a stand-in that carries no digits', () => {
    expect(personKeyFor({ email: 'pabc@phone.invalid' })).toEqual({ refused: 'bad_email' });
  });
  it('trims and keeps a real email and a phone together', () => {
    expect(personKeyFor({ phone: ' +919000000008 ', email: ' A@Example.com ', name: ' Asha ' })).toEqual({ phone: '+919000000008', email: 'A@Example.com', name: 'Asha' });
  });
});

describe('[security] linkOrCreateUser: the call', () => {
  it('never reaches the database for a refused key', async () => {
    const { tx, calls } = fakeTx([]);
    expect(await linkOrCreateUser(tx, WS, { phone: 'bad' })).toEqual({ outcome: 'refused', reason: 'bad_phone' });
    expect(calls).toHaveLength(0);
  });
  it('passes the workspace and the normalised key, and maps created', async () => {
    const { tx, calls } = fakeTx([{ outcome: 'created', user_id: 'u1', matched_by: null }]);
    expect(await linkOrCreateUser(tx, WS, { email: 'p919000000008@phone.invalid', name: 'N' })).toEqual({ outcome: 'created', userId: 'u1' });
    expect(calls[0]).toEqual([WS, '+919000000008', null, 'N']);
  });
  it('maps linked with how it matched', async () => {
    const { tx } = fakeTx([{ outcome: 'linked', user_id: 'u2', matched_by: 'both' }]);
    expect(await linkOrCreateUser(tx, WS, { phone: '+919000000008', email: 'a@example.com' })).toEqual({ outcome: 'linked', userId: 'u2', matchedBy: 'both' });
  });
  it('maps linked by email as email, not both (the caller may refuse an email-only match)', async () => {
    const { tx } = fakeTx([{ outcome: 'linked', user_id: 'u4', matched_by: 'email' }]);
    expect(await linkOrCreateUser(tx, WS, { phone: '+919000000008', email: 'a@example.com' })).toEqual({ outcome: 'linked', userId: 'u4', matchedBy: 'email' });
  });
  it('maps no_phone and email_only as themselves, not as no_key', async () => {
    for (const reason of ['no_phone', 'email_only'] as const) {
      const { tx } = fakeTx([{ outcome: 'refused', user_id: null, matched_by: reason }]);
      expect(await linkOrCreateUser(tx, WS, { email: 'a@example.com' })).toEqual({ outcome: 'refused', reason });
    }
  });
  it('maps the database refusals', async () => {
    const { tx } = fakeTx([{ outcome: 'refused', user_id: null, matched_by: 'conflict' }]);
    expect(await linkOrCreateUser(tx, WS, { phone: '+919000000008' })).toEqual({ outcome: 'refused', reason: 'conflict' });
  });
  it('keeps the order of a list and refuses nothing it can answer', async () => {
    const { tx } = fakeTx([
      { outcome: 'created', user_id: 'a', matched_by: null },
      { outcome: 'linked', user_id: 'b', matched_by: 'phone' },
    ]);
    const out = await linkOrCreateUsers(tx, WS, [{ phone: '+919000000008' }, { phone: 'x' }, { phone: '+14155550123' }]);
    expect(out).toEqual<LinkResult[]>([{ outcome: 'created', userId: 'a' }, { outcome: 'refused', reason: 'bad_phone' }, { outcome: 'linked', userId: 'b', matchedBy: 'phone' }]);
  });
  it('carries no phone, email or name in any result', async () => {
    const { tx } = fakeTx([{ outcome: 'linked', user_id: 'u3', matched_by: 'email' }]);
    const r = await linkOrCreateUser(tx, WS, { phone: '+919000000008', email: 'secret@example.com', name: 'Secret Name' });
    const text = JSON.stringify(r);
    for (const v of ['9000000008', 'secret@example.com', 'Secret Name']) expect(text).not.toContain(v);
  });
});
