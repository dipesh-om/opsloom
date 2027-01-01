import { type MigrationMembersResult, uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { addRole, defineAttr, dropCreatedWorkspaces, makeTable, makeWorkspace, colReq } from '../support/factories';
import { as, http } from '../support/http';
import { SOURCE, base, bearer, openBatch, openImport, useWorkspace } from '../support/migration-import';
import { SEED } from '../support/tokens';

// MEM-B3 and MEM-B4: the first-pass members writer. The route, its gate, and every rule of the spec's table, through the real window,
// key and route (the deployment test below uses no `asMigrationCaller`). Synthetic fixtures only: `example-co.test` emails, made-up phones, opaque keys.

jest.setTimeout(300_000);

let t: TestApp;
let ws: string;
const made = new Set<string>();

/** A made-up number in a range no real subscriber holds, a new one on every call. */
let seq = Math.floor(Math.random() * 9_999);
const phone = (): string => {
  const p = `+1555010${String(seq++ % 9_999).padStart(4, '0')}`;
  made.add(p);
  return p;
};
const key = (): string => `staff-${uuidv7().slice(-12)}`;
const standIn = (p: string): string => `p${p.slice(1)}@phone.invalid`;

type Row = { key: string; phone?: string; name?: string; email?: string; role?: string; roleKeys?: string[]; attributes?: Record<string, unknown>; status?: string };
const put = (batchId: string, rows: Row[]) => http().post(`${base()}/batches/${batchId}/members`).set(bearer()).send({ rows });
const run = async (rows: Row[], batchId?: string): Promise<MigrationMembersResult> => {
  const r = await put(batchId ?? (await openBatch('members')), rows);
  expect(r.status).toBe(200);
  return r.body as MigrationMembersResult;
};
const one = (r: MigrationMembersResult, k: string) => r.results.find((x) => x.key === k)!;

const userOf = async (p: string) => (await adminSql<{ id: string; email: string; name: string }>(`select id, email::text, name from identity.users where phone_number = $1`, [p]))[0];
const memberOf = async (userId: string, w = ws) => (await adminSql<{ role: string; role_keys: string[]; attributes: Record<string, unknown>; status: string }>(`select role, role_keys, attributes, status from public.workspace_members where workspace_id = $1 and user_id = $2`, [w, userId]))[0];
const keyedTo = async (k: string) => (await adminSql<{ user_id: string }>(`select user_id from public.migration_member_ids where workspace_id = $1 and legacy_source = $2 and legacy_id = $3`, [ws, SOURCE, k]))[0]?.user_id;
const countUsers = async (): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from identity.users`))[0]!.n);
const credentialCounts = async (): Promise<number[]> => {
  const out: number[] = [];
  for (const tbl of ['accounts', 'two_factors', 'sessions', 'verifications']) out.push(Number((await adminSql<{ n: string }>(`select count(*) as n from identity.${tbl}`))[0]!.n));
  return out;
};
const memberAudit = async () => adminSql<{ action: string; target_id: string | null; data: Record<string, unknown> }>(`select action, target_id, data from public.audit_log where workspace_id = $1 and action in ('member.migrate', 'migration.batch.members') order by created_at, id`, [ws]);

beforeAll(async () => {
  t = await createTestApp();
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  useWorkspace(ws);
  await openImport();
  await addRole(ws, 'driver', ['read_tables']);
  await addRole(ws, 'sees_all', ['unmask_data']);
  await defineAttr(ws, 'grade', 'text');
  await defineAttr(ws, 'shift', 'select', [{ value: 'day', label: 'Day' }, { value: 'night', label: 'Night' }] as never);
  await defineAttr(ws, 'reports_to', 'member');
});
// the file makes more than 120 import calls a minute on a fast machine
beforeEach(() => adminSql(`delete from public.rate_buckets where workspace_id = $1 and bucket_key like 'route:migration-batch:%'`, [ws]));
afterAll(async () => {
  await dropCreatedWorkspaces();
  if (made.size > 0) await adminSql(`delete from identity.users where phone_number = any($1::text[])`, [[...made]]);
  await t?.close();
  await closeAdminSql();
});

describe('[security] [migration] the members route and its gate', () => {
  test('needs the migration key: a person token and no token are refused', async () => {
    const id = await openBatch('members');
    expect((await as('alice').post(`${base()}/batches/${id}/members`).send({ rows: [{ key: key(), phone: phone() }] })).status).toBeGreaterThanOrEqual(401);
    expect((await as('alice').post(`${base()}/batches/${id}/members`).send({ rows: [{ key: key(), phone: phone() }] })).status).toBeLessThanOrEqual(403);
    expect((await http().post(`${base()}/batches/${id}/members`).send({ rows: [{ key: key() }] })).status).toBe(401);
  });

  test('a batch of another kind, and a closed batch, take no members', async () => {
    const ledger = await openBatch('ledger');
    expect((await put(ledger, [{ key: key(), phone: phone() }])).status).toBe(422);
    const closed = await openBatch('members');
    expect((await http().post(`${base()}/batches/${closed}/close`).set(bearer()).send({})).status).toBe(200);
    expect((await put(closed, [{ key: key(), phone: phone() }])).status).toBe(409);
  });

  test('an unknown key in the body or a row, and too many rows, are a 422', async () => {
    const id = await openBatch('members');
    expect((await http().post(`${base()}/batches/${id}/members`).set(bearer()).send({ rows: [{ key: 'a' }], extra: 1 })).status).toBe(422);
    expect((await put(id, [{ key: 'a', extra: 1 } as never])).status).toBe(422);
    expect((await put(id, Array.from({ length: 1001 }, (_, i) => ({ key: `k${i}` })))).status).toBe(422);
  });

  test('the summary audit entry holds counts and no phone, key or name', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, name: 'Synthetic Person' }]);
    const text = JSON.stringify(await memberAudit());
    expect(text).toContain('migration.batch.members');
    for (const secret of [p, p.slice(1), k, 'Synthetic Person']) expect(text).not.toContain(secret);
  });
});

describe('[security] [migration] create or link a member by phone', () => {
  test('MW-DEP-1: through the real #gate and the members route, the function creates a person for the live key with an open window', async () => {
    const [p, k] = [phone(), key()];
    const before = await countUsers();
    const r = await run([{ key: k, phone: p, name: 'New Person' }]);
    expect(one(r, k)).toEqual({ key: k, status: 'inserted' });
    expect(await countUsers()).toBe(before + 1);
    const u = (await userOf(p))!;
    expect(u.email).toBe(standIn(p));
    expect(await memberOf(u.id)).toMatchObject({ role: 'member', role_keys: [], status: 'active' });
    expect(await keyedTo(k)).toBe(u.id);
  });

  test('an existing user with that phone is linked, not duplicated', async () => {
    const p = phone();
    const id = (await adminSql<{ id: string }>(`insert into identity.users (email, name, phone_number) values ($1, 'Existing', $2) returning id`, [`existing-${uuidv7().slice(-8)}@example-co.test`, p]))[0]!.id;
    const [before, k] = [await countUsers(), key()];
    expect(one(await run([{ key: k, phone: p, name: 'Other Name' }]), k).status).toBe('inserted');
    expect(await countUsers()).toBe(before);
    expect(await keyedTo(k)).toBe(id);
    expect((await userOf(p))!.name).toBe('Existing');
  });

  test('a row with a real email still makes the stand-in email, and no user carries the real one', async () => {
    const [p, k, email] = [phone(), key(), `real-${uuidv7().slice(-8)}@example-co.test`];
    await run([{ key: k, phone: p, email }, { key: key(), phone: phone(), email: `real2-${uuidv7().slice(-8)}@example-co.test` }]);
    expect((await userOf(p))!.email).toBe(standIn(p));
    expect(await adminSql(`select 1 from identity.users where email = $1`, [email])).toHaveLength(0);
  });

  test('the planting scenario creates nothing: a victim email is never linked or changed', async () => {
    const victim = `victim-${uuidv7().slice(-8)}@example-co.test`;
    const vid = (await adminSql<{ id: string }>(`insert into identity.users (email, name) values ($1, 'Victim') returning id`, [victim]))[0]!.id;
    const [p, k] = [phone(), key()];
    expect(one(await run([{ key: k, phone: p, email: victim }]), k).status).toBe('inserted');
    expect(await keyedTo(k)).not.toBe(vid);
    expect((await userOf(p))!.email).toBe(standIn(p));
    expect(await memberOf(vid)).toBeUndefined();
    expect((await adminSql<{ email: string; phone_number: string | null }>(`select email::text, phone_number from identity.users where id = $1`, [vid]))[0]).toEqual({ email: victim, phone_number: null });
    await adminSql(`delete from identity.users where id = $1`, [vid]);
  });

  test('a row without a phone is no_phone (200, not 422) and the others load', async () => {
    const [a, b, c] = [key(), key(), key()];
    const users = await countUsers();
    const r = await run([{ key: a }, { key: b, email: `only-${uuidv7().slice(-8)}@example-co.test` }, { key: c, phone: phone() }]);
    expect([one(r, a), one(r, b)]).toEqual([{ key: a, status: 'refused', reason: 'no_phone' }, { key: b, status: 'refused', reason: 'no_phone' }]);
    expect(one(r, c).status).toBe('inserted');
    expect(await countUsers()).toBe(users + 1);
    expect(r).toMatchObject({ inserted: 1, refused: 2 });
  });

  test('a user holding the stand-in email under another phone is user_conflict and nothing changes', async () => {
    const p = phone();
    const holder = (await adminSql<{ id: string }>(`insert into identity.users (email, name, phone_number) values ($1, 'Holder', $2) returning id`, [standIn(p), '+15550109999']))[0]!.id;
    made.add('+15550109999');
    const [before, k] = [await countUsers(), key()];
    expect(one(await run([{ key: k, phone: p }]), k)).toEqual({ key: k, status: 'refused', reason: 'user_conflict' });
    expect(await countUsers()).toBe(before);
    expect(await keyedTo(k)).toBeUndefined();
    expect(await memberOf(holder)).toBeUndefined();
  });

  test('a bad phone refuses one row and writes no user', async () => {
    const [k, users] = [key(), await countUsers()];
    expect(one(await run([{ key: k, phone: '12345' }]), k)).toEqual({ key: k, status: 'refused', reason: 'invalid_phone' });
    expect(await countUsers()).toBe(users);
  });

  test('a phone as a key is refused, an opaque hash passes', async () => {
    const [a, b, c, ok] = [phone(), phone().slice(1), '+1 (555) 010-0001', 'a'.repeat(64)];
    const r = await run([{ key: a, phone: phone() }, { key: b, phone: phone() }, { key: c, phone: phone() }, { key: ok, phone: phone() }]);
    expect([one(r, a).reason, one(r, b).reason, one(r, c).reason]).toEqual(['key_is_phone', 'key_is_phone', 'key_is_phone']);
    expect(one(r, ok).status).toBe('inserted');
  });

  test('no credential rows are made', async () => {
    const before = await credentialCounts();
    await run([{ key: key(), phone: phone() }, { key: key(), phone: phone() }]);
    expect(await credentialCounts()).toEqual(before);
  });
});

describe('[security] [migration] re-runs, roles, attributes and what a person changed', () => {
  test('a re-run is unchanged, and a new batch key too: one user, one member, one key', async () => {
    const [p, k] = [phone(), key()];
    const rows = [{ key: k, phone: p, roleKeys: ['driver'], attributes: { grade: 'a' } }];
    const users = await countUsers();
    expect(one(await run(rows), k).status).toBe('inserted');
    expect(one(await run(rows), k).status).toBe('unchanged');
    expect(one(await run(rows), k).status).toBe('unchanged');
    expect(await countUsers()).toBe(users + 1);
    expect(await adminSql(`select 1 from public.migration_member_ids where workspace_id = $1 and legacy_id = $2`, [ws, k])).toHaveLength(1);
  });

  test('unknown, system and unmask roles refuse the row, the others land', async () => {
    const [a, b, c, d, e] = [key(), key(), key(), key(), key()];
    const r = await run([
      { key: a, phone: phone(), roleKeys: ['nope'] },
      { key: b, phone: phone(), roleKeys: ['admin'] },
      { key: c, phone: phone(), roleKeys: ['sees_all'] },
      { key: d, phone: phone(), roleKeys: ['driver'] },
      { key: e, phone: phone(), role: 'admin' },
    ]);
    expect([one(r, a).reason, one(r, b).reason, one(r, c).reason, one(r, e).reason]).toEqual(['unknown_role', 'owner_or_admin_refused', 'unmask_role_refused', 'owner_or_admin_refused']);
    expect(one(r, d).status).toBe('inserted');
    expect(await keyedTo(a)).toBeUndefined();
    expect(await keyedTo(c)).toBeUndefined();
  });

  test('when the member role row holds unmask_data every row is refused', async () => {
    const other = (await makeWorkspace('alice')).id;
    const root = `/v1/workspaces/${other}/migration`;
    expect((await as('alice').post(`${root}/window`).send({ hours: 2 })).status).toBe(201);
    const minted = await as('alice').post(`/v1/workspaces/${other}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
    const auth = { authorization: `Bearer ${(minted.body as { key: string }).key}` };
    await adminSql(`update public.workspace_roles set permissions = array_append(permissions, 'unmask_data') where workspace_id = $1 and key = 'member'`, [other]);
    const batch = await http().post(`${root}/batches`).set(auth).send({ key: `b-${uuidv7()}`, kind: 'members', source: SOURCE });
    expect(batch.status).toBe(201);
    const [k, users] = [key(), await countUsers()];
    const res = await http().post(`${root}/batches/${(batch.body as { id: string }).id}/members`).set(auth).send({ rows: [{ key: k, phone: phone() }] });
    expect(res.status).toBe(200);
    expect(one(res.body as MigrationMembersResult, k).reason).toBe('unmask_role_refused');
    expect(await countUsers()).toBe(users);
  });

  test('duplicates never abort the request', async () => {
    const [a, b, c, d] = [key(), key(), key(), key()];
    const p = phone();
    const r = await run([{ key: a, phone: p }, { key: a, phone: phone() }, { key: b, phone: p }, { key: c, phone: phone() }]);
    expect(one(r, a).status).toBe('inserted');
    expect(r.results.filter((x) => x.reason === 'duplicate_key_in_request')).toHaveLength(1);
    expect(one(r, b)).toEqual({ key: b, status: 'refused', reason: 'person_already_keyed' });
    expect(one(r, c).status).toBe('inserted');
    // across batches: a second key for the same person
    expect(one(await run([{ key: d, phone: p }]), d).reason).toBe('person_already_keyed');
  });

  test('what a person changed is never overwritten', async () => {
    const [suspendedK, rolesK, okK] = [key(), key(), key()];
    const [ps, pr, pk] = [phone(), phone(), phone()];
    await run([{ key: suspendedK, phone: ps, roleKeys: ['driver'] }, { key: rolesK, phone: pr, roleKeys: ['driver'] }, { key: okK, phone: pk, roleKeys: ['driver'] }]);
    const [us, ur] = [(await userOf(ps))!.id, (await userOf(pr))!.id];
    await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws, us]);
    await adminSql(`update public.workspace_members set role_keys = '{}' where workspace_id = $1 and user_id = $2`, [ws, ur]);
    const r = await run([{ key: suspendedK, phone: ps, roleKeys: ['driver'] }, { key: rolesK, phone: pr, roleKeys: ['driver'], attributes: { grade: 'z' } }, { key: okK, phone: pk, roleKeys: ['driver'], attributes: { grade: 'z' } }]);
    expect([one(r, suspendedK).reason, one(r, rolesK).reason]).toEqual(['changed_since_migration', 'changed_since_migration']);
    expect(one(r, okK).status).toBe('updated');
    expect((await memberOf(us))!.status).toBe('suspended');
    expect((await memberOf(ur))!).toMatchObject({ role_keys: [], attributes: {} });
  });

  test('a pending invitation refuses the row, an expired or revoked one does not, and a member added before is not migrated', async () => {
    const [pInv, pExp, pRev, pAdded] = [phone(), phone(), phone(), phone()];
    const inv = (email: string, extra = '') => adminSql(`insert into public.workspace_invitations (workspace_id, email, role, token_hash, invited_by ${extra ? ', ' + extra.split('=')[0] : ''}) values ($1, $2, 'member', $3, $4 ${extra ? ', ' + extra.split('=')[1] : ''})`, [ws, email, `h-${uuidv7()}`, SEED.users.alice]);
    await inv(standIn(pInv));
    await inv(standIn(pExp), `expires_at=now() - interval '1 day'`);
    await inv(standIn(pRev), `revoked_at=now()`);
    const realEmail = `invited-${uuidv7().slice(-8)}@example-co.test`;
    await inv(realEmail);
    const added = (await adminSql<{ id: string }>(`insert into identity.users (email, name, phone_number) values ($1, 'Added', $2) returning id`, [`added-${uuidv7().slice(-8)}@example-co.test`, pAdded]))[0]!.id;
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')`, [ws, added]);
    const [a, b, c, d, e] = [key(), key(), key(), key(), key()];
    const r = await run([{ key: a, phone: pInv }, { key: b, phone: pExp }, { key: c, phone: pRev }, { key: d, phone: pAdded }, { key: e, phone: phone(), email: realEmail }]);
    expect([one(r, a).reason, one(r, b).status, one(r, c).status, one(r, d).reason, one(r, e).reason]).toEqual(['pending_invitation', 'inserted', 'inserted', 'existing_member_not_migrated', 'pending_invitation']);
    expect(await keyedTo(d)).toBeUndefined();
  });

  test('a new attribute defined later is not a person edit', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, attributes: { grade: 'a' } }]);
    await defineAttr(ws, `later_${uuidv7().slice(-6)}`.replace(/-/g, '_'), 'text');
    expect(one(await run([{ key: k, phone: p, attributes: { grade: 'b' } }]), k).status).toBe('updated');
    expect((await memberOf((await userOf(p))!.id))!.attributes).toEqual({ grade: 'b' });
  });

  test('delta: a later batch updates untouched members and adds new ones; attributes merge key by key', async () => {
    const [p, k, k2] = [phone(), key(), key()];
    await run([{ key: k, phone: p, attributes: { grade: 'a' } }]);
    const r = await run([{ key: k, phone: p, attributes: { shift: 'day' } }, { key: k2, phone: phone() }]);
    expect([one(r, k).status, one(r, k2).status]).toEqual(['updated', 'inserted']);
    expect((await memberOf((await userOf(p))!.id))!.attributes).toEqual({ grade: 'a', shift: 'day' });
  });

  test('suspended: made suspended, then reactivated by a later active row only while untouched', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, status: 'suspended' }]);
    const id = (await userOf(p))!.id;
    expect((await memberOf(id))!.status).toBe('suspended');
    expect(one(await run([{ key: k, phone: p, status: 'active' }]), k).status).toBe('updated');
    expect((await memberOf(id))!.status).toBe('active');
  });

  test('a later row that leaves status and role keys out keeps what the member holds', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, status: 'suspended', roleKeys: ['driver'] }]);
    const id = (await userOf(p))!.id;
    expect(one(await run([{ key: k, phone: p, attributes: { grade: 'm' } }]), k).status).toBe('updated');
    expect(await memberOf(id)).toMatchObject({ status: 'suspended', role_keys: ['driver'], attributes: { grade: 'm' } });
  });

  test('owner and admin are never created or changed', async () => {
    const [po, k] = [phone(), key()];
    const owner = (await adminSql<{ id: string }>(`insert into identity.users (email, name, phone_number) values ($1, 'Boss', $2) returning id`, [`boss-${uuidv7().slice(-8)}@example-co.test`, po]))[0]!.id;
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')`, [ws, owner]);
    await adminSql(`insert into public.migration_member_ids (workspace_id, legacy_source, legacy_id, user_id, batch_id, written) select $1, $2, $3, $4, id, 'x' from public.migration_batches where workspace_id = $1 limit 1`, [ws, SOURCE, k, owner]);
    expect(one(await run([{ key: k, phone: po, roleKeys: ['driver'] }]), k).reason).toBe('existing_privileged_member');
    expect(await memberOf(owner)).toMatchObject({ role: 'admin', role_keys: [] });
  });

  test('a phone change makes no second account: the key naming another user is legacy_id_conflict', async () => {
    const [p1, p2, k] = [phone(), phone(), key()];
    await run([{ key: k, phone: p1 }]);
    const users = await countUsers();
    expect(one(await run([{ key: k, phone: p2 }]), k)).toEqual({ key: k, status: 'refused', reason: 'legacy_id_conflict' });
    expect(await countUsers()).toBe(users);
    expect(await userOf(p2)).toBeUndefined();
    expect(await keyedTo(k)).toBe((await userOf(p1))!.id);
  });

  test('typed attributes: unknown keys, wrong types and sourced ids that do not exist are refused; a member-type attribute is refused in the first pass', async () => {
    const tbl = (await makeTable(ws, 'alice', `src_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name', required: true })])).id;
    const hub = `hub_${uuidv7().slice(-6)}`.replace(/-/g, '_');
    await defineAttr(ws, hub, 'select');
    await adminSql(`update public.workspace_attributes set options_source = $3::jsonb where workspace_id = $1 and key = $2`, [ws, hub, JSON.stringify({ table: tbl, labelColumn: 'name' })]);
    const [a, b, c, d, e] = [key(), key(), key(), key(), key()];
    const r = await run([
      { key: a, phone: phone(), attributes: { nope: 1 } },
      { key: b, phone: phone(), attributes: { shift: 'weekend' } },
      { key: c, phone: phone(), attributes: { [hub]: uuidv7() } },
      { key: d, phone: phone(), attributes: { reports_to: SEED.users.alice } },
      { key: e, phone: phone(), attributes: { grade: 'x', shift: 'night' } },
    ]);
    expect([one(r, a).reason, one(r, b).reason, one(r, c).reason, one(r, d).reason, one(r, e).status]).toEqual(['bad_attributes', 'bad_attributes', 'bad_attributes', 'member_attribute_in_first_pass', 'inserted']);
  });

  test('a refused row leaves nothing behind: no user, no key, no membership', async () => {
    const [p, k] = [phone(), key()];
    const [users, keys] = [await countUsers(), Number((await adminSql<{ n: string }>(`select count(*) as n from public.migration_member_ids where workspace_id = $1`, [ws]))[0]!.n)];
    expect(one(await run([{ key: k, phone: p, roleKeys: ['nope'] }]), k).reason).toBe('unknown_role');
    expect(await countUsers()).toBe(users);
    expect(await userOf(p)).toBeUndefined();
    expect(Number((await adminSql<{ n: string }>(`select count(*) as n from public.migration_member_ids where workspace_id = $1`, [ws]))[0]!.n)).toBe(keys);
  });

  test('one audit entry per changed member, without personal data', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, name: 'Audit Person', roleKeys: ['driver'], attributes: { grade: 'q' } }]);
    await run([{ key: k, phone: p, name: 'Audit Person', roleKeys: ['driver'], attributes: { grade: 'q' } }]);
    const id = (await userOf(p))!.id;
    const mine = (await memberAudit()).filter((a) => a.action === 'member.migrate' && a.target_id === id);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.data).toMatchObject({ created: true, roleKeys: { added: ['driver'], removed: [] }, status: { from: null, to: 'active' }, grantsUnmask: false, revokesUnmask: false });
    const text = JSON.stringify(await memberAudit());
    for (const secret of [p, p.slice(1), k, 'Audit Person']) expect(text).not.toContain(secret);
  });
});

describe('[security] [migration] the members route refuses through its own gate', () => {
  const fresh = async () => {
    const w = (await makeWorkspace('alice')).id;
    const root = `/v1/workspaces/${w}/migration`;
    expect((await as('alice').post(`${root}/window`).send({ hours: 2 })).status).toBe(201);
    const minted = await as('alice').post(`/v1/workspaces/${w}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
    const auth = { authorization: `Bearer ${(minted.body as { key: string }).key}` };
    const batch = await http().post(`${root}/batches`).set(auth).send({ key: `b-${uuidv7()}`, kind: 'members', source: SOURCE });
    expect(batch.status).toBe(201);
    return { w, root, auth, id: (batch.body as { id: string }).id, id_key: (minted.body as { id: string }).id };
  };
  const written = async (w: string) => Number((await adminSql<{ n: string }>(`select count(*) as n from public.migration_member_ids where workspace_id = $1`, [w]))[0]!.n);

  test('a closed window refuses the call and writes nothing', async () => {
    const f = await fresh();
    expect((await as('alice').delete(`${f.root}/window`)).status).toBe(200);
    const [users, p, k] = [await countUsers(), phone(), key()];
    const r = await http().post(`${f.root}/batches/${f.id}/members`).set(f.auth).send({ rows: [{ key: k, phone: p }] });
    expect(r.status).toBe(403);
    expect(await countUsers()).toBe(users);
    expect(await userOf(p)).toBeUndefined();
    expect(await written(f.w)).toBe(0);
  });

  test('a revoked key is refused and writes nothing', async () => {
    const f = await fresh();
    expect((await as('alice').post(`/v1/workspaces/${f.w}/api-keys/${f.id_key}/revoke`).send({ reason: 'test' })).status).toBe(200);
    const [users, p] = [await countUsers(), phone()];
    expect((await http().post(`${f.root}/batches/${f.id}/members`).set(f.auth).send({ rows: [{ key: key(), phone: p }] })).status).toBe(401);
    expect(await countUsers()).toBe(users);
    expect(await userOf(p)).toBeUndefined();
    expect(await written(f.w)).toBe(0);
  });

  test('a refusal inside the function fails the request, it is not an internal row', async () => {
    const [users, p] = [await countUsers(), phone()];
    const id = await openBatch('members');
    await adminSql('revoke execute on function private.link_or_create_user(uuid, text, text, text, uuid) from wb_app');
    try {
      const r = await put(id, [{ key: key(), phone: p }]);
      expect(r.status).toBeGreaterThanOrEqual(500);
    } finally {
      await adminSql('grant execute on function private.link_or_create_user(uuid, text, text, text, uuid) to wb_app');
    }
    expect(await countUsers()).toBe(users);
    expect(await userOf(p)).toBeUndefined();
  });
});

describe('[security] [migration] what the owner changed, what is counted and what is audited', () => {
  test('an owner edit of an attribute the migration wrote survives every later batch', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, attributes: { grade: 'a' } }]);
    const id = (await userOf(p))!.id;
    await adminSql(`update public.workspace_members set attributes = jsonb_set(attributes, '{grade}', '"owner"') where workspace_id = $1 and user_id = $2`, [ws, id]);
    for (const attrs of [{ shift: 'day' }, { shift: 'night' }, { grade: 'b' }]) {
      expect(one(await run([{ key: k, phone: p, attributes: attrs }]), k)).toEqual({ key: k, status: 'refused', reason: 'changed_since_migration' });
    }
    expect((await memberOf(id))!.attributes).toEqual({ grade: 'owner' });
  });

  test('an owner edit after a batch that wrote another key survives', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, attributes: { grade: 'a' } }]);
    expect(one(await run([{ key: k, phone: p, attributes: { shift: 'day' } }]), k).status).toBe('updated');
    const id = (await userOf(p))!.id;
    await adminSql(`update public.workspace_members set attributes = jsonb_set(attributes, '{grade}', '"owner"') where workspace_id = $1 and user_id = $2`, [ws, id]);
    expect(one(await run([{ key: k, phone: p, attributes: { grade: 'b' } }]), k).reason).toBe('changed_since_migration');
    expect((await memberOf(id))!.attributes).toMatchObject({ grade: 'owner' });
  });

  test('a null attribute value removes that attribute and leaves the others', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, attributes: { grade: 'a' } }]);
    await run([{ key: k, phone: p, attributes: { shift: 'day' } }]);
    expect(one(await run([{ key: k, phone: p, attributes: { grade: null } }]), k).status).toBe('updated');
    expect((await memberOf((await userOf(p))!.id))!.attributes).toEqual({ shift: 'day' });
  });

  test('the batch counters, the summary entry and the per-member entry count what happened', async () => {
    const batch = await openBatch('members');
    const [a, b, c] = [key(), key(), key()];
    const [pa, pb] = [phone(), phone()];
    await run([{ key: a, phone: pa, roleKeys: ['driver'] }], batch);
    const r = await run([{ key: a, phone: pa, roleKeys: ['driver'] }, { key: b, phone: pb, name: 'Named Person' }, { key: c }, { key: c }, { key: key(), phone: phone(), roleKeys: ['nope'] }], batch);
    expect(r).toMatchObject({ inserted: 1, updated: 0, unchanged: 1, refused: 3 });
    expect(r.results.filter((x) => x.reason === 'duplicate_key_in_request')).toHaveLength(1);
    expect((await adminSql<{ inserted: number; updated: number; unchanged: number }>(`select inserted, updated, unchanged from public.migration_batches where workspace_id = $1 and id = $2`, [ws, batch]))[0]).toEqual({ inserted: 2, updated: 0, unchanged: 1 });
    const summaries = (await memberAudit()).filter((x) => x.action === 'migration.batch.members' && JSON.stringify(x.data).includes(batch));
    expect(summaries.map((s) => s.data)).toEqual(expect.arrayContaining([expect.objectContaining({ inserted: 1, unchanged: 1, refused: 3 })]));
    expect((await userOf(pb))!.name).toBe('Named Person');
    const ub = (await userOf(pb))!.id;
    expect((await memberAudit()).find((x) => x.action === 'member.migrate' && x.target_id === ub)!.data).toMatchObject({ created: true, changed: ['created'] });
    // a later row that changes attributes only reports what changed
    expect(one(await run([{ key: b, phone: pb, attributes: { grade: 'z' } }], batch), b).status).toBe('updated');
    expect((await memberAudit()).filter((x) => x.action === 'member.migrate' && x.target_id === ub).at(-1)!.data).toMatchObject({ created: false, changed: ['attributes'] });
  });

  test('revoking unmask is derived: a role that gained unmask is left by a row without it, and the audit says so', async () => {
    const role = `lead_${uuidv7().slice(-6)}`.replace(/-/g, '_');
    await addRole(ws, role, ['read_tables']);
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, roleKeys: [role] }]);
    await adminSql(`update public.workspace_roles set permissions = array_append(permissions, 'unmask_data') where workspace_id = $1 and key = $2`, [ws, role]);
    expect(one(await run([{ key: k, phone: p, roleKeys: [role] }]), k).reason).toBe('unmask_role_refused');
    expect(one(await run([{ key: k, phone: p, roleKeys: [] }]), k).status).toBe('updated');
    const id = (await userOf(p))!.id;
    expect((await memberAudit()).filter((x) => x.action === 'member.migrate' && x.target_id === id).at(-1)!.data).toMatchObject({ grantsUnmask: false, revokesUnmask: true });
  });

  test('an owner or admin with no key is existing_privileged_member', async () => {
    const [p, k] = [phone(), key()];
    const admin = (await adminSql<{ id: string }>(`insert into identity.users (email, name, phone_number) values ($1, 'Lead', $2) returning id`, [`lead-${uuidv7().slice(-8)}@example-co.test`, p]))[0]!.id;
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')`, [ws, admin]);
    expect(one(await run([{ key: k, phone: p }]), k)).toEqual({ key: k, status: 'refused', reason: 'existing_privileged_member' });
    expect(await keyedTo(k)).toBeUndefined();
  });
});

describe('[security] [migration] a removed member stays removed (the tombstone)', () => {
  const remove = (userId: string, w = ws) => adminSql(`delete from public.workspace_members where workspace_id = $1 and user_id = $2`, [w, userId]);

  test('after the owner removes a migrated member the next batch refuses the key and the phone, and counts it', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p, roleKeys: ['driver'] }]);
    const id = (await userOf(p))!.id;
    await remove(id);
    expect(await keyedTo(k)).toBe(id); // the key row outlives the membership
    const [users, batch] = [await countUsers(), await openBatch('members')];
    const other = key();
    const r = await run([{ key: k, phone: p, roleKeys: ['driver'] }, { key: other, phone: p }], batch);
    expect(r.results).toEqual([{ key: k, status: 'refused', reason: 'removed_by_owner' }, { key: other, status: 'refused', reason: 'removed_by_owner' }]);
    expect(r.refused).toBe(2);
    expect(await memberOf(id)).toBeUndefined();
    expect(await countUsers()).toBe(users);
    expect(await keyedTo(other)).toBeUndefined();
    expect(JSON.stringify((await memberAudit()).at(-1))).toContain('"refused":2');
  });

  test('another source and a new key for the same phone is still the tombstone', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p }]);
    const id = (await userOf(p))!.id;
    await remove(id);
    const users = await countUsers();
    const other = (await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${uuidv7()}`, kind: 'members', source: 'legacy-other' })).body.id as string;
    const k2 = key();
    expect(one(await run([{ key: k2, phone: p }], other), k2)).toEqual({ key: k2, status: 'refused', reason: 'removed_by_owner' });
    expect(await memberOf(id)).toBeUndefined();
    expect(await keyedTo(k2)).toBeUndefined();
    expect(await countUsers()).toBe(users);
  });

  test('a hand re-add clears it: the next batch makes no duplicate and the member stays active', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p }]);
    const id = (await userOf(p))!.id;
    await remove(id);
    expect(one(await run([{ key: k, phone: p }]), k).reason).toBe('removed_by_owner');
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')`, [ws, id]);
    const users = await countUsers();
    expect(one(await run([{ key: k, phone: p }]), k).status).toBe('unchanged');
    expect(await countUsers()).toBe(users);
    expect(await memberOf(id)).toMatchObject({ status: 'active', role: 'member' });
    expect(await adminSql(`select 1 from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, id])).toHaveLength(1);
  });

  test('a tombstone in one workspace does not touch another workspace', async () => {
    const [p, k] = [phone(), key()];
    await run([{ key: k, phone: p }]);
    await remove((await userOf(p))!.id);
    const w2 = (await makeWorkspace('alice')).id;
    const root = `/v1/workspaces/${w2}/migration`;
    expect((await as('alice').post(`${root}/window`).send({ hours: 2 })).status).toBe(201);
    const minted = await as('alice').post(`/v1/workspaces/${w2}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
    const auth = { authorization: `Bearer ${(minted.body as { key: string }).key}` };
    const b = await http().post(`${root}/batches`).set(auth).send({ key: `b-${uuidv7()}`, kind: 'members', source: SOURCE });
    const res = await http().post(`${root}/batches/${(b.body as { id: string }).id}/members`).set(auth).send({ rows: [{ key: k, phone: p }] });
    expect(res.status).toBe(200);
    expect(one(res.body as MigrationMembersResult, k).status).toBe('inserted');
  });
});
