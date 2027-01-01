import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { linkOrCreateUser, type LinkResult } from '../../src/modules/identity/link-or-create-user';
import { asMigrationCaller, asSession, closeMigrationCallerPool } from '../support/as-migration-caller';
import { adminSql, closeAdminSql } from '../support/db';
import { SEED } from '../support/tokens';

// (WXI-H3) The gate inside private.link_or_create_user, with the real roles: every session below is `wb_service` with the role `wb_app`
// (as DbService opens it), never a superuser. A refusal is a 42501 `link_user_forbidden` and creates nothing.
describe('[security] link-or-create user: who may create a user', () => {
  const alice = SEED.users.alice; // owner of the test workspace, and creator of the keys and the window
  const bob = SEED.users.bob; // an ordinary member
  const quinn = SEED.users.quinn; // platform_admin (seed.sql)
  const pat = SEED.users.pat; // platform_owner
  const ws = randomUUID();
  const other = randomUUID();
  let key = ''; // the live migration key of `ws`
  const made: string[] = [];
  let seq = Math.floor(Math.random() * 1e6);
  const phone = (): string => `+9190${String(100_000_00 + seq++).padStart(8, '0')}`;
  const route = (id: string) => ({ sub: id, role: 'authenticated' });
  const worker = { role: 'wb_worker', workspace_id: ws };

  const ALPHA = 'abcdefghijklmnopqrstuvwxyz234567';
  const prefix = (): string => Array.from({ length: 10 }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join('');
  /** A key row of its own (the credential columns are immutable once written, so a test mints the key it needs). */
  const mintKey = async (o: { workspace?: string; scopes?: string[]; createdBy?: string; expired?: boolean } = {}): Promise<string> => {
    const id = randomUUID();
    await adminSql(
      `insert into public.api_keys (workspace_id, id, name, key_prefix, key_hash, scopes, created_at, expires_at, created_by)
       values ($1, $2, 'Migration', $3, decode(repeat('ef', 32), 'hex'), $4::text[],
               now() - interval '2 days', case when $5::boolean then now() - interval '1 day' else now() + interval '1 day' end, $6)`,
      [o.workspace ?? ws, id, prefix(), o.scopes ?? ['migration:write'], o.expired ?? false, o.createdBy ?? alice],
    );
    return id;
  };
  const workspaces: string[] = [];
  /** A workspace with an owner (alice), an ordinary member (bob), its migration principal, an open window opened by the owner, and its one live migration key. */
  const fixture = async (o: { id?: string; keyBy?: string; keyExpired?: boolean } = {}): Promise<{ ws: string; key: string }> => {
    const id = o.id ?? randomUUID();
    const key = randomUUID();
    workspaces.push(id);
    await adminSql(`insert into public.workspaces (id, name, slug, key, owner_id) values ($1, 'WXI H3', $2, $3, $4)`, [id, `wxi-h3-${id.slice(0, 8)}`, `wxi_h3_${id.slice(0, 8)}`, alice]);
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'owner'), ($1, $3, 'member')`, [id, alice, bob]);
    await adminSql(`insert into public.migration_principals (workspace_id) values ($1)`, [id]);
    await adminSql(`insert into public.migration_windows (workspace_id, opened_by, expires_at) values ($1, $2, now() + interval '1 day')`, [id, alice]);
    await adminSql(
      `insert into public.api_keys (workspace_id, id, name, key_prefix, key_hash, scopes, created_at, expires_at, created_by)
       values ($1, $2, 'Migration', $3, decode(repeat('ab', 32), 'hex'), array['migration:write'], now() - interval '2 days',
               case when $4::boolean then now() - interval '1 day' else now() + interval '1 day' end, $5)`,
      [id, key, prefix(), o.keyExpired ?? false, o.keyBy ?? alice],
    );
    return { ws: id, key };
  };
  const expectForbidden = async (run: Promise<unknown>) => expect(run).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('link_user_forbidden') });
  const track = (r: LinkResult): LinkResult => {
    if (r.outcome !== 'refused') made.push(r.userId);
    return r;
  };
  const exists = async (p: string) => (await adminSql(`select 1 from identity.users where phone_number = $1`, [p])).length > 0;
  /** A refused call in `run` leaves no user for `p`. */
  const refused = async (p: string, run: () => Promise<unknown>) => {
    await expectForbidden(run());
    expect(await exists(p)).toBe(false);
  };

  let keyOther = '';
  beforeAll(async () => {
    await fixture({ id: ws }).then((f) => (key = f.key));
    keyOther = (await fixture({ id: other })).key;
  });
  afterAll(async () => {
    if (made.length) await adminSql(`delete from identity.users where id = any($1::uuid[])`, [made]);
    await adminSql(`delete from public.workspaces where id = any($1::uuid[])`, [workspaces]);
    await closeMigrationCallerPool();
    await closeAdminSql();
  });
  /** Puts the fixtures back to a live key, an open window and an active owner. */
  afterEach(async () => {
    await adminSql(`update public.migration_windows set closed_at = null, opened_by = $2, expires_at = now() + interval '1 day' where workspace_id = $1`, [ws, alice]);
    await adminSql(`update public.workspace_members set role = 'owner', status = 'active' where workspace_id = $1 and user_id = $2`, [ws, alice]);
    await adminSql(`update public.workspaces set status = 'active' where id = $1`, [ws]);
  });

  describe('refused', () => {
    it('a plain route session', async () => {
      const p = phone();
      await refused(p, () => asSession({ claims: route(alice) }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('a worker session without the key', async () => {
      const p = phone();
      await refused(p, () => asSession({ claims: worker }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('an ordinary member of a workspace whose migration window is open', async () => {
      const p = phone();
      await refused(p, () => asSession({ claims: route(bob) }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    // Key ids are not secret. The setting alone is a claim: the session must also carry the worker claims of the system actor for this workspace.
    // Beyond that, what stops a route from setting the key is that only MigrationService#gate does (the single-setter scan).
    it('a member with the live key set in the session', async () => {
      const p = phone();
      await refused(p, () => asSession({ claims: route(bob), migrationKey: key }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it("a worker of another workspace, or one that carries a sub, with the live key set", async () => {
      const p = phone();
      await refused(p, () => asSession({ claims: { role: 'wb_worker', workspace_id: other }, migrationKey: key }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
      await refused(p, () => asSession({ claims: { ...worker, sub: alice }, migrationKey: key }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('an empty wb.migration_key (the setting reads back as the empty string): 42501, not 22P02', async () => {
      const p = phone();
      await refused(p, () => asSession({ claims: worker, migrationKey: '' }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('a wb.migration_key that is not a uuid', async () => {
      const p = phone();
      await refused(p, () => asSession({ claims: worker, migrationKey: 'not-a-uuid' }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('a key that is unknown', async () => {
      const p = phone();
      await refused(p, () => asMigrationCaller(ws, randomUUID(), (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('a revoked key', async () => {
      const p = phone();
      const f = await fixture();
      await adminSql(`update public.api_keys set revoked_at = now(), revoked_reason = 'test' where id = $1`, [f.key]);
      await refused(p, () => asMigrationCaller(f.ws, f.key, (tx) => linkOrCreateUser(tx, f.ws, { phone: p })));
    });
    it('an expired key', async () => {
      const p = phone();
      const f = await fixture({ keyExpired: true });
      await refused(p, () => asMigrationCaller(f.ws, f.key, (tx) => linkOrCreateUser(tx, f.ws, { phone: p })));
    });
    it('a key with another scope', async () => {
      const p = phone();
      const rows = await mintKey({ scopes: ['rows:read'] });
      await refused(p, () => asMigrationCaller(ws, rows, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it("another workspace's key", async () => {
      const p = phone();
      await refused(p, () => asMigrationCaller(ws, keyOther, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('a key whose creator is not an active owner', async () => {
      const p = phone();
      const f = await fixture({ keyBy: bob });
      await refused(p, () => asMigrationCaller(f.ws, f.key, (tx) => linkOrCreateUser(tx, f.ws, { phone: p })));
    });
    it('a closed window', async () => {
      const p = phone();
      await adminSql(`update public.migration_windows set closed_at = now() where workspace_id = $1`, [ws]);
      await refused(p, () => asMigrationCaller(ws, key, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('an expired window', async () => {
      const p = phone();
      await adminSql(`alter table public.migration_windows disable trigger user`);
      try {
        await adminSql(`update public.migration_windows set opened_at = now() - interval '2 days', expires_at = now() - interval '1 day' where workspace_id = $1`, [ws]);
        await refused(p, () => asMigrationCaller(ws, key, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
      } finally {
        await adminSql(`alter table public.migration_windows enable trigger user`);
      }
    });
    it('a window whose opener is no longer an active owner', async () => {
      const p = phone();
      await adminSql(`update public.migration_windows set opened_by = $2 where workspace_id = $1`, [ws, bob]);
      await refused(p, () => asMigrationCaller(ws, key, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('a window whose opener has been demoted', async () => {
      const p = phone();
      await adminSql(`update public.workspace_members set role = 'member' where workspace_id = $1 and user_id = $2`, [ws, alice]);
      await refused(p, () => asMigrationCaller(ws, key, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('a workspace without its migration principal', async () => {
      const p = phone();
      await adminSql(`delete from public.migration_principals where workspace_id = $1`, [ws]);
      try {
        await refused(p, () => asMigrationCaller(ws, key, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
      } finally {
        await adminSql(`insert into public.migration_principals (workspace_id) values ($1)`, [ws]);
      }
    });
    it('a platform admin on an active workspace', async () => {
      const p = phone();
      await refused(p, () => asSession({ claims: route(quinn) }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
    it('an owner of a suspended workspace (not a platform admin)', async () => {
      const p = phone();
      await adminSql(`update public.workspaces set status = 'suspended' where id = $1`, [ws]);
      await refused(p, () => asSession({ claims: route(alice) }, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
    });
  });

  describe('allowed', () => {
    it('the live key with an open window', async () => {
      const p = phone();
      const r = track(await asMigrationCaller(ws, key, (tx) => linkOrCreateUser(tx, ws, { phone: p })));
      expect(r.outcome).toBe('created');
      expect(await exists(p)).toBe(true);
    });
    it('a second call for the same person links, in the same session', async () => {
      const p = phone();
      const [a, b] = await asMigrationCaller(ws, key, async (tx) => [track(await linkOrCreateUser(tx, ws, { phone: p })), track(await linkOrCreateUser(tx, ws, { phone: p }))]);
      expect(a.outcome).toBe('created');
      expect(b).toMatchObject({ outcome: 'linked', matchedBy: 'phone' });
    });
    it('planting: a real email given with a phone is never stored; the person gets the stand-in address', async () => {
      const p = phone();
      const victim = `victim-${randomUUID().slice(0, 8)}@corp.test`;
      const r = track(await asMigrationCaller(ws, key, (tx) => linkOrCreateUser(tx, ws, { phone: p, email: victim })));
      expect(r.outcome).toBe('created');
      const rows = await adminSql(`select email::text as email from identity.users where phone_number = $1`, [p]);
      expect(rows).toEqual([{ email: `p${p.slice(1)}@phone.invalid` }]);
      expect(await adminSql(`select 1 from identity.users where email = $1`, [victim])).toHaveLength(0);
    });
    it('a person with only an email that matches nobody is refused (no_phone), and nothing is created', async () => {
      const e = `nobody-${randomUUID().slice(0, 8)}@corp.test`;
      const r = await asMigrationCaller(ws, key, (tx) => linkOrCreateUser(tx, ws, { email: e }));
      expect(r).toEqual({ outcome: 'refused', reason: 'no_phone' });
      expect(await adminSql(`select 1 from identity.users where email = $1`, [e])).toHaveLength(0);
    });
    it('an address alone never links through this gate: a new phone with the email of an existing user is refused (email_only)', async () => {
      const e = `existing-${randomUUID().slice(0, 8)}@corp.test`;
      const p = phone();
      // the existing user is made out of band, as the test database's owner role
      const mine = (await adminSql(`insert into identity.users (id, email, name) values (gen_random_uuid(), $1, 'Existing') returning id`, [e]))[0]!.id as string;
      made.push(mine);
      const r = await asMigrationCaller(ws, key, (tx) => linkOrCreateUser(tx, ws, { phone: p, email: e }));
      expect(r).toEqual({ outcome: 'refused', reason: 'email_only' });
      expect(await exists(p)).toBe(false);
    });
    it('p_id is ignored through the migration gate', async () => {
      const p = phone();
      const wanted = randomUUID();
      const rows = await asMigrationCaller(ws, key, async (tx) => {
        const r = (await sql<{ outcome: string; user_id: string }>`select * from private.link_or_create_user(${ws}::uuid, ${p}, null, '', ${wanted}::uuid)`.execute(tx)).rows[0]!;
        made.push(r.user_id);
        return r;
      });
      expect(rows.outcome).toBe('created');
      expect(rows.user_id).not.toBe(wanted);
    });
    it('a platform admin on a SUSPENDED workspace, and p_id is honoured', async () => {
      await adminSql(`update public.workspaces set status = 'suspended' where id = $1`, [ws]);
      for (const who of [quinn, pat]) {
        const q = phone();
        const w = randomUUID();
        const r = await asSession({ claims: route(who) }, async (tx) => {
            return (await sql<{ outcome: string; user_id: string }>`select * from private.link_or_create_user(${ws}::uuid, ${q}, null, '', ${w}::uuid)`.execute(tx)).rows[0]!;
        });
        made.push(r.user_id);
        expect(r).toMatchObject({ outcome: 'created', user_id: w });
      }
    });
  });

  // The real gate sets the key itself. Until the members-writer plan (wb#714, Part A / MEM-A3) lands `#gate`, there is nothing to drive.
  // WXI-DEP-1 is un-skipped by ce-l1 in its next PR after that merges.
  it.skip('WXI-DEP-1: a call through the real migration gate (#gate) creates a user, and the same call outside it is refused', () => undefined);
});
