// SP-CB-01 slice 2: the Postgres SensitiveStore over private.secrets (`sv:<ws>:<token>`). Fictional data only; values are built at run time
// and no assertion message prints one.
import { randomBytes } from 'node:crypto';
import { DbService } from '../../src/db/db.service';
import type { TenantContext } from '../../src/common/request-context';
import { SecretsAdminService } from '../../src/common/secrets/secrets-admin.service';
import { SensitiveValueService } from '../../src/common/secrets/sensitive-value.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { readSecret } from '../support/secrets';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

const fake = (tag: string): string => `fake-${tag}-${randomBytes(9).toString('hex')}`;
let t: TestApp;
let db: DbService;
let svc: SensitiveValueService;
let admin: SecretsAdminService;
let ws: string;
let other: string;
const ctxFor = (inWs: string, user: keyof typeof SEED.users = 'alice'): TenantContext => ({
  workspaceId: inWs,
  actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} },
  requestId: `req-sv-${Math.random().toString(36).slice(2, 8)}`,
});
const rows = (inWs: string) => adminSql<{ id: string; name: string; dek_version: number; ciphertext: Buffer }>(`select id, name, dek_version, ciphertext from private.secrets where workspace_id = $1 and name like 'sv:%' order by name`, [inWs]);

beforeAll(async () => {
  t = await createTestApp();
  db = t.app.get(DbService);
  svc = t.app.get(SensitiveValueService, { strict: false });
  admin = t.app.get(SecretsAdminService, { strict: false });
  ws = (await makeWorkspace('alice')).id;
  other = (await makeWorkspace('bob')).id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] [security] Postgres sensitive value store', () => {
  test('write seals under sv:<ws>:<token>; the value is not in the table and unmask returns it', async () => {
    const v = fake('v');
    const token = await db.withTenant(ctxFor(ws), (tx) => svc.write(tx, ws, v));
    const [r] = await rows(ws);
    expect(r!.name).toBe(`sv:${ws}:${token}`);
    expect(r!.id).toBe(token);
    expect(r!.ciphertext.toString('utf8').includes(v)).toBe(false);
    expect((await readSecret(r!.name)) === v).toBe(true);
    const back = await db.withTenant(ctxFor(ws), (tx) => svc.unmask(tx, ws, token));
    expect(back === v).toBe(true);
  });

  test('another workspace cannot resolve the token, and a non-member cannot even call the store', async () => {
    const token = await db.withTenant(ctxFor(ws), (tx) => svc.write(tx, ws, fake('iso')));
    expect(await db.withTenant(ctxFor(other, 'bob'), (tx) => svc.unmask(tx, other, token))).toBeNull();
    await expect(db.withTenant(ctxFor(other, 'bob'), (tx) => svc.unmask(tx, ws, token))).rejects.toThrow();
    await expect(db.withTenant(ctxFor(other, 'bob'), (tx) => svc.write(tx, ws, fake('x')))).rejects.toThrow();
  });

  test('delete removes the vault entry', async () => {
    const token = await db.withTenant(ctxFor(ws), (tx) => svc.write(tx, ws, fake('del')));
    await db.withTenant(ctxFor(ws), (tx) => svc.delete(tx, ws, token));
    expect((await rows(ws)).some((r) => r.id === token)).toBe(false);
    expect(await db.withTenant(ctxFor(ws), (tx) => svc.unmask(tx, ws, token))).toBeNull();
  });

  test('rotate() re-encrypts the sv: rows under a new DEK; the old ciphertext no longer decrypts and the value survives', async () => {
    const v = fake('rot');
    const token = await db.withTenant(ctxFor(ws), (tx) => svc.write(tx, ws, v));
    const before = (await rows(ws)).find((r) => r.id === token)!;
    const res = await admin.rotateWorkspace(ws, 'req-sv-rotate');
    expect(res!.to).toBe(res!.from + 1);
    expect(res!.reencrypted).toBeGreaterThanOrEqual(1);
    const after = (await rows(ws)).find((r) => r.id === token)!;
    expect(after.dek_version).toBe(res!.to);
    expect(after.ciphertext.equals(before.ciphertext)).toBe(false);
    // the old DEK version is retired, so the previous ciphertext has no key left
    const old = await adminSql(`select 1 from private.workspace_keys where workspace_id = $1 and version = $2 and retired_at is not null`, [ws, before.dek_version]);
    expect(old.length).toBe(1);
    expect((await readSecret(after.name)) === v).toBe(true);
    expect((await db.withTenant(ctxFor(ws), (tx) => svc.unmask(tx, ws, token))) === v).toBe(true);
  });
});
