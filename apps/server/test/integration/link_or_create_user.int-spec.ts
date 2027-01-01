import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import type { DB } from '../../src/db/schema.generated';
import { linkOrCreateUser, linkOrCreateUsers, type LinkResult } from '../../src/modules/identity/link-or-create-user';
import { adminSql } from '../support/db';

// (WXI-H2) The wrapper over private.link_or_create_user on a real database. These run as the superuser login (the operator gate); the
// gate itself is proved with the real roles in link_or_create_user_gate.int-spec.ts and db/tests/link_or_create_user.test.sql.
describe('[security] link-or-create user: link, create, conflict, rollback, race', () => {
  const ws = 'acacacac-0000-0000-0000-000000000001'; // the dev seed's Acme; the operator gate does not depend on its state
  let pool: Pool;
  let db: Kysely<DB>;
  const made: string[] = [];
  let seq = Math.floor(Math.random() * 1e6);
  // a fresh phone and email per call: 9 digits after +91, never a real number (the +91 9xxxxxxxxx range of a test run)
  const phone = (): string => `+9190${String(100_000_00 + seq++).padStart(8, '0')}`;
  const email = (): string => `h2-${Date.now().toString(36)}-${seq++}@example.test`;

  beforeAll(() => {
    const url = process.env.DATABASE_URL_DIRECT;
    if (!url) throw new Error('needs DATABASE_URL_DIRECT');
    pool = new Pool({ connectionString: url, max: 4 });
    db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  });
  afterAll(async () => {
    if (made.length) await adminSql(`delete from identity.users where id = any($1::uuid[])`, [made]);
    await db.destroy();
  });
  const track = (r: LinkResult): LinkResult => {
    if (r.outcome !== 'refused') made.push(r.userId);
    return r;
  };
  const user = async (id: string) => (await adminSql<{ email: string; phone_number: string | null; name: string; email_verified: boolean; phone_number_verified: boolean }>(`select email::text, phone_number, name, email_verified, phone_number_verified from identity.users where id = $1`, [id]))[0];

  it('creates a person, then links the same phone, the same email and both', async () => {
    const p = phone();
    const e = email();
    const created = track(await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, { phone: p, email: e, name: 'Test Person' })));
    expect(created.outcome).toBe('created');
    const id = (created as { userId: string }).userId;
    expect(await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, { phone: p }))).toEqual({ outcome: 'linked', userId: id, matchedBy: 'phone' });
    expect(await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, { email: e.toUpperCase() }))).toEqual({ outcome: 'linked', userId: id, matchedBy: 'email' });
    expect(await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, { phone: p, email: e }))).toEqual({ outcome: 'linked', userId: id, matchedBy: 'both' });
    // nothing on the existing person was updated by a link
    expect(await user(id)).toMatchObject({ email: e, phone_number: p, name: 'Test Person' });
    const again = await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, { phone: p, email: e, name: 'Another Name' }));
    expect(again).toMatchObject({ outcome: 'linked' });
    expect((await user(id)).name).toBe('Test Person');
  });

  it('refuses a person whose phone and email belong to two different users, and moves nothing', async () => {
    const [a, b] = [{ phone: phone() }, { email: email() }];
    const ua = track(await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, a))) as { userId: string };
    const ub = track(await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, b))) as { userId: string };
    const before = [await user(ua.userId), await user(ub.userId)];
    expect(await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, { phone: a.phone, email: b.email }))).toEqual({ outcome: 'refused', reason: 'conflict' });
    expect([await user(ua.userId), await user(ub.userId)]).toEqual(before);
  });

  it('creates a phone-only person with the stand-in address and no accounts, sessions, factors, codes or verified flags', async () => {
    const p = phone();
    const r = track(await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, { email: `p${p.slice(1)}@phone.invalid` })));
    expect(r.outcome).toBe('created');
    const id = (r as { userId: string }).userId;
    expect(await user(id)).toMatchObject({ email: `p${p.slice(1)}@phone.invalid`, phone_number: p, name: '', email_verified: false, phone_number_verified: false });
    for (const t of ['accounts', 'sessions', 'two_factors', 'two_factor_used_codes']) {
      expect(await adminSql(`select 1 from identity.${t} where user_id = $1`, [id])).toHaveLength(0);
    }
    expect(await adminSql(`select 1 from identity.security_events where user_id = $1 and kind = 'created_by_gate'`, [id])).toHaveLength(1);
    // linking by the stand-in address again finds the same person by phone
    expect(await db.transaction().execute((tx) => linkOrCreateUser(tx, ws, { email: `p${p.slice(1)}@phone.invalid` }))).toEqual({ outcome: 'linked', userId: id, matchedBy: 'phone' });
  });

  it('refuses before the database for a bad phone, a bad email and no key', async () => {
    expect(await linkOrCreateUser(db, ws, { phone: '12345' })).toEqual({ outcome: 'refused', reason: 'bad_phone' });
    expect(await linkOrCreateUser(db, ws, { email: 'nope' })).toEqual({ outcome: 'refused', reason: 'bad_email' });
    expect(await linkOrCreateUser(db, ws, {})).toEqual({ outcome: 'refused', reason: 'no_key' });
  });

  it('a rolled-back transaction, and a rolled-back savepoint, leave no user', async () => {
    const p1 = phone();
    await expect(
      db.transaction().execute(async (tx) => {
        expect((await linkOrCreateUser(tx, ws, { phone: p1 })).outcome).toBe('created');
        throw new Error('refuse the row');
      }),
    ).rejects.toThrow('refuse the row');
    expect(await adminSql(`select 1 from identity.users where phone_number = $1`, [p1])).toHaveLength(0);

    const p2 = phone();
    const kept = phone();
    await db.transaction().execute(async (tx) => {
      track(await linkOrCreateUser(tx, ws, { phone: kept }));
      await sql`savepoint row_1`.execute(tx);
      expect((await linkOrCreateUser(tx, ws, { phone: p2 })).outcome).toBe('created');
      await sql`rollback to savepoint row_1`.execute(tx);
    });
    expect(await adminSql(`select 1 from identity.users where phone_number = $1`, [p2])).toHaveLength(0);
    expect(await adminSql(`select 1 from identity.users where phone_number = $1`, [kept])).toHaveLength(1);
    expect(await adminSql(`select 1 from identity.security_events e join identity.users u on u.id = e.user_id where u.phone_number = $1`, [p2])).toHaveLength(0);
  });

  it('two transactions creating the same new person at once end in one user, one created and one linked', async () => {
    const p = phone();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // the first holds its insert open (uncommitted) until the second has started waiting on the unique index
    const first = db.transaction().execute(async (tx) => {
      const r = await linkOrCreateUser(tx, ws, { phone: p });
      await gate;
      return r;
    });
    await new Promise((r) => setTimeout(r, 300));
    const second = db.transaction().execute((tx) => linkOrCreateUser(tx, ws, { phone: p }));
    await new Promise((r) => setTimeout(r, 300));
    release();
    const results = (await Promise.all([first, second])).map(track);
    expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'linked']);
    expect(new Set(results.map((r) => (r as { userId: string }).userId)).size).toBe(1);
    expect(await adminSql(`select 1 from identity.users where phone_number = $1`, [p])).toHaveLength(1);
  });

  it('answers a list in order', async () => {
    const [a, b] = [phone(), phone()];
    const out = await db.transaction().execute((tx) => linkOrCreateUsers(tx, ws, [{ phone: a }, { phone: 'x' }, { phone: b }, { phone: a }]));
    out.forEach(track);
    expect(out.map((r) => r.outcome)).toEqual(['created', 'refused', 'created', 'linked']);
  });
});
