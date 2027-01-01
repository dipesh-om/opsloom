// The workspace-group operations (roles, attributes, workspace settings) compose inside ONE caller-owned `withDdl` transaction (their `…InTx`
// helpers): no permission check, post-commit work handed back instead of run, everything rolling back with the caller. The first caller is the
// config apply. Fictional data only.
import type { AttributeDefinitionDTO, UpsertAttributeRequest } from '@wb/types';
import { TxWorkspaceMismatchError } from '../../src/common/assert-tx-workspace';
import { runPostCommit, type PostCommit } from '../../src/common/post-commit';
import { runWithRequestContext, type RequestContext, type TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AttributesService } from '../../src/modules/workspace/attributes.service';
import { RolesService, type UpsertRoleBody } from '../../src/modules/workspace/roles.service';
import { WorkspacesService } from '../../src/modules/workspace/workspaces.service';
import { withRole } from '../../src/modules/tables/ddl/ddl-executor';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, makeWorkflowFixture, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

type Tx = Parameters<Parameters<DbService['withDdl']>[2]>[0];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ROLE: UpsertRoleBody = { name: 'Dispatcher', description: null, permissions: ['view_audit'] };
const ROLE2: UpsertRoleBody = { name: 'Dispatcher II', description: 'edited', permissions: ['view_audit', 'manage_members'] };
const ATTR: UpsertAttributeRequest = { label: 'Region', type: 'text', options: null, source: null, position: 0 };
const ATTR2: UpsertAttributeRequest = { label: 'Home region', type: 'text', options: null, source: null, position: 1 };

describe('[tenancy] role, attribute and settings helpers inside one withDdl transaction', () => {
  let t: TestApp;
  let db: DbService;
  let roles: RolesService;
  let attrs: AttributesService;
  let workspaces: WorkspacesService;
  let ws: string;
  let ctx: TenantContext;
  let n = 0;
  const key = (base: string): string => `${base}_${++n}`;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    roles = t.app.get(RolesService);
    attrs = t.app.get(AttributesService);
    workspaces = t.app.get(WorkspacesService);
    ws = (await makeWorkspace('alice')).id;
    // 'owner' as the first role: the caller-membership rules are satisfied, as for the applying owner
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-cfg-workspace' };
  }, 60_000);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  // the config apply's shape: one withDdl transaction, metadata writes as the app role (RLS applies)
  const run = <T>(fn: (tx: Tx) => Promise<T>, c: TenantContext = ctx): Promise<T> => db.withDdl(c, null, (tx) => withRole(tx, 'wb_app', () => fn(tx)));
  const boom = new Error('last step failed');

  /** Rolls `act` back (a throw after it) and commits it; `observe` must show no change after the first and a change after the second. */
  const rollbackThenCommit = async (act: (tx: Tx) => Promise<unknown>, observe: () => Promise<string>): Promise<void> => {
    const before = await observe();
    await expect(run(async (tx) => { await act(tx); throw boom; })).rejects.toThrow('last step failed');
    expect(await observe()).toBe(before);
    await run(act);
    expect(await observe()).not.toBe(before);
  };

  // --- observers (admin connection, outside the transactions under test) ---
  const one = async (text: string, params: unknown[]): Promise<string> => (await adminSql<{ s: string }>(text, params))[0]?.s ?? '';
  const roleState = (k: string) =>
    one(`select coalesce(string_agg(name || '|' || coalesce(description, '') || '|' || permissions::text, ';'), '') s from public.workspace_roles where workspace_id = $1 and key = $2`, [ws, k]);
  const attrState = (k: string) => one(`select coalesce(string_agg(label || '|' || type || '|' || position::text, ';'), '') s from public.workspace_attributes where workspace_id = $1 and key = $2`, [ws, k]);
  const settingsState = () => one(`select settings::text s from public.workspaces where id = $1`, [ws]);
  const auditData = (action: string, targetId: string) =>
    adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = $2 and target_id = $3 order by created_at`, [ws, action, targetId]);
  const newRole = async (body: UpsertRoleBody = ROLE): Promise<string> => {
    const k = key('role');
    await addRole(ws, k, body.permissions);
    return k;
  };
  const newAttr = async (): Promise<string> => {
    const k = key('attr');
    await adminSql(`insert into public.workspace_attributes (workspace_id, key, label, type, options, position) values ($1, $2, 'Region', 'text', 'null'::jsonb, 0)`, [ws, k]);
    return k;
  };
  const marker = (log: string[]): PostCommit => ({ name: 'marker', run: async () => void log.push('post') });

  describe('one transaction with a role, an attribute and the settings', () => {
    const steps = async (tx: Tx, rKey: string, aKey: string, log: string[]): Promise<PostCommit[]> => {
      const post: PostCommit[] = [];
      post.push(...(await roles.upsertInTx(tx, ctx, rKey, ROLE)).post);
      post.push(...(await attrs.upsertInTx(tx, ctx, aKey, ATTR)).post);
      post.push(...(await workspaces.updateSettingsInTx(tx, ctx, { settings: { timezone: 'Asia/Kolkata' } })).post);
      post.push(marker(log)); // a helper may hand work back: it must run once, after the commit, and never on a rollback
      return post;
    };

    it('commits atomically; the post-commit work runs once, after the commit', async () => {
      const rKey = key('role_all');
      const aKey = key('attr_all');
      const log: string[] = [];
      const post = await run(async (tx) => steps(tx, rKey, aKey, log));
      expect(log).toEqual([]); // the helpers ran nothing themselves
      expect(await roleState(rKey)).toContain('Dispatcher');
      expect(await attrState(aKey)).toBe('Region|text|0');
      expect(await settingsState()).toContain('Asia/Kolkata');
      expect((await runPostCommit(post)).every((r) => r.ok)).toBe(true);
      expect(log).toEqual(['post']);
    });

    it('rolls back everything when the last step throws, and runs no post-commit work', async () => {
      const rKey = key('role_gone');
      const aKey = key('attr_gone');
      const log: string[] = [];
      const before = await settingsState();
      const handed: PostCommit[] = [];
      await expect(
        run(async (tx) => {
          handed.push(...(await steps(tx, rKey, aKey, log)));
          throw boom;
        }),
      ).rejects.toThrow('last step failed');
      expect(handed.length).toBeGreaterThan(0);
      expect(log).toEqual([]); // nobody ran it
      expect(await roleState(rKey)).toBe('');
      expect(await attrState(aKey)).toBe('');
      expect(await settingsState()).toBe(before);
      expect(await auditData('role.upsert', rKey)).toEqual([]);
      expect(await auditData('attribute.upsert', aKey)).toEqual([]);
    });
  });

  describe('every entry point commits and rolls back', () => {
    it('RolesService.upsertInTx (create)', async () => {
      const k = key('role_c');
      await rollbackThenCommit((tx) => roles.upsertInTx(tx, ctx, k, ROLE), () => roleState(k));
      expect((await auditData('role.upsert', k)).length).toBe(1); // the rolled-back attempt left no audit row
    });
    it('RolesService.upsertInTx (edit)', async () => {
      const k = await newRole();
      await rollbackThenCommit((tx) => roles.upsertInTx(tx, ctx, k, ROLE2), () => roleState(k));
    });
    it('RolesService.removeInTx', async () => {
      const k = await newRole();
      await rollbackThenCommit((tx) => roles.removeInTx(tx, ctx, k), async () => ((await roleState(k)) === '' ? 'gone' : 'there'));
      expect((await auditData('role.delete', k)).length).toBe(1);
    });
    it('AttributesService.upsertInTx', async () => {
      const k = key('attr_c');
      await rollbackThenCommit((tx) => attrs.upsertInTx(tx, ctx, k, ATTR), () => attrState(k));
      const e = await newAttr();
      await rollbackThenCommit((tx) => attrs.upsertInTx(tx, ctx, e, ATTR2), () => attrState(e));
    });
    it('AttributesService.removeInTx', async () => {
      const k = await newAttr();
      await rollbackThenCommit((tx) => attrs.removeInTx(tx, ctx, k), async () => ((await attrState(k)) === '' ? 'gone' : 'there'));
    });
    it('WorkspacesService.updateSettingsInTx', async () => {
      let flip = 0;
      await rollbackThenCommit(
        (tx) => workspaces.updateSettingsInTx(tx, ctx, { settings: { timezone: 'Europe/Paris' }, maxInvokeDepth: 3 + flip++ }),
        () => one(`select settings::text || max_invoke_depth::text s from public.workspaces where id = $1`, [ws]),
      );
    });
  });

  describe('the helpers keep the errors of the public methods', () => {
    it('an unknown permission and a bad key are refused before any write', async () => {
      await expect(run((tx) => roles.upsertInTx(tx, ctx, 'Bad Key', ROLE))).rejects.toMatchObject({ code: 'invalid_key' });
      await expect(run((tx) => roles.upsertInTx(tx, ctx, key('r'), { ...ROLE, permissions: ['no_such_permission'] }))).rejects.toMatchObject({ code: 'unknown_permission' });
      await expect(run((tx) => attrs.upsertInTx(tx, ctx, 'Bad Key', ATTR))).rejects.toMatchObject({ code: 'invalid_key' });
      await expect(run((tx) => attrs.removeInTx(tx, ctx, 'no_such_attr'))).rejects.toMatchObject({ code: 'not_found' });
      await expect(run((tx) => roles.removeInTx(tx, ctx, 'no_such_role'))).rejects.toMatchObject({ code: 'not_found' });
      await expect(run((tx) => roles.removeInTx(tx, ctx, 'admin'))).rejects.toMatchObject({ code: 'system_role' });
    });
    it('the role helpers need a user actor (forbidden); the attribute helpers do not', async () => {
      const sys: TenantContext = { ...ctx, actor: { kind: 'system', userId: null, roles: [], attributes: {} } };
      await expect(run((tx) => roles.upsertInTx(tx, sys, key('r'), ROLE), sys)).rejects.toMatchObject({ code: 'forbidden' });
      const k = key('attr_sys');
      // the attribute helpers have no membership check, so any actor succeeds
      await expect(run((tx) => attrs.upsertInTx(tx, sys, k, ATTR), sys)).resolves.toBeDefined();
    });
    it('a role still named by a published workflow cannot be removed (role_in_use), and nothing changes', async () => {
      const k = await newRole();
      await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'go', allowedRoles: [k] }] });
      await expect(run((tx) => roles.removeInTx(tx, ctx, k))).rejects.toMatchObject({ code: 'role_in_use' });
      expect(await roleState(k)).not.toBe('');
    });
    it('an attribute still read by a member cannot be removed (attribute_in_use)', async () => {
      const k = await newAttr();
      await adminSql(`update public.workspace_members set attributes = attributes || jsonb_build_object($3::text, 'x') where workspace_id = $1 and user_id = $2`, [ws, SEED.users.alice, k]);
      await expect(run((tx) => attrs.removeInTx(tx, ctx, k))).rejects.toMatchObject({ code: 'attribute_in_use' });
      expect(await attrState(k)).not.toBe('');
      await adminSql(`update public.workspace_members set attributes = attributes - $3::text where workspace_id = $1 and user_id = $2`, [ws, SEED.users.alice, k]);
    });
  });

  describe('the transaction must have been opened for the context workspace', () => {
    it('workspace helpers throw TxWorkspaceMismatchError and write nothing', async () => {
      const other: TenantContext = { ...ctx, workspaceId: '00000000-0000-4000-8000-0000000000aa' };
      const rk = await newRole();
      const ak = await newAttr();
      const before = await settingsState();
      const mismatch = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(TxWorkspaceMismatchError);
      await mismatch(run((tx) => roles.upsertInTx(tx, other, key('r'), ROLE)));
      await mismatch(run((tx) => roles.removeInTx(tx, other, rk)));
      await mismatch(run((tx) => attrs.upsertInTx(tx, other, key('a'), ATTR)));
      await mismatch(run((tx) => attrs.removeInTx(tx, other, ak)));
      await mismatch(run((tx) => workspaces.updateSettingsInTx(tx, other, { settings: { timezone: 'Asia/Tokyo' } })));
      expect(await roleState(rk)).not.toBe('');
      expect(await attrState(ak)).not.toBe('');
      expect(await settingsState()).toBe(before);
    });
  });

  describe('the public methods keep their behaviour', () => {
    it('public upsert, edit, remove and update still work end to end (the route checks the permission)', async () => {
      const rk = key('role_pub');
      expect((await roles.upsert(ctx, rk, ROLE)).key).toBe(rk);
      expect((await roles.upsert(ctx, rk, ROLE2)).name).toBe('Dispatcher II');
      await roles.remove(ctx, rk);
      expect(await roleState(rk)).toBe('');
      const ak = key('attr_pub');
      const dto: AttributeDefinitionDTO = await attrs.upsert(ctx, ak, ATTR);
      expect(dto.key).toBe(ak);
      await attrs.remove(ctx, ak);
      expect(await attrState(ak)).toBe('');
      const updated = await workspaces.update(ctx, { settings: { timezone: 'Asia/Dubai' } });
      expect(updated.settings.timezone).toBe('Asia/Dubai');
      expect(await workspaces.update(ctx, { settings: { timezone: 'Asia/Dubai' } })).toMatchObject({ id: ws }); // no change: no write
    });
  });

  describe('a second transaction changing the object while the first waits for the lock: the first sees fresh state', () => {
    /** Holds `lockSql` in a second transaction, starts `act`, checks it is waiting, then runs `changeSql` and commits. */
    const whileLocked = async <T>(lockSql: string, changeSql: string | null, params: unknown[], act: () => Promise<T>): Promise<PromiseSettledResult<T>> => {
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query(lockSql, params);
        const p = act();
        const settled = Promise.allSettled([p]);
        expect(await Promise.race([settled.then(() => 'done'), sleep(600).then(() => 'waiting')])).toBe('waiting');
        if (changeSql) await c.query(changeSql, params);
        await c.query('commit');
        return (await settled)[0];
      } catch (e) {
        await c.query('rollback').catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
    };
    const roleRow = `select 1 from public.workspace_roles where workspace_id = $1 and key = $2 for update`;
    const roleGone = `delete from public.workspace_roles where workspace_id = $1 and key = $2`;
    const attrRow = `select 1 from public.workspace_attributes where workspace_id = $1 and key = $2 for update`;
    const attrGone = `delete from public.workspace_attributes where workspace_id = $1 and key = $2`;

    it('RolesService.upsertInTx sees the role deleted meanwhile (creates it)', async () => {
      const k = await newRole();
      const res = await whileLocked(roleRow, roleGone, [ws, k], () => run((tx) => roles.upsertInTx(tx, ctx, k, ROLE2)));
      expect(res.status).toBe('fulfilled');
      expect(await roleState(k)).toContain('Dispatcher II');
      expect(await auditData('role.upsert', k)).toMatchObject([{ data: { created: true } }]);
    });
    it('RolesService.removeInTx sees the role deleted meanwhile (not_found)', async () => {
      const k = await newRole();
      const res = await whileLocked(roleRow, roleGone, [ws, k], () => run((tx) => roles.removeInTx(tx, ctx, k)));
      expect(res).toMatchObject({ status: 'rejected', reason: { code: 'not_found' } });
    });
    it('AttributesService.upsertInTx sees the attribute deleted meanwhile (creates it)', async () => {
      const k = await newAttr();
      const res = await whileLocked(attrRow, attrGone, [ws, k], () => run((tx) => attrs.upsertInTx(tx, ctx, k, ATTR2)));
      expect(res.status).toBe('fulfilled');
      expect(await attrState(k)).toBe('Home region|text|1');
      expect(await auditData('attribute.upsert', k)).toMatchObject([{ data: { created: true } }]);
    });
    it('AttributesService.removeInTx sees the attribute deleted meanwhile (not_found)', async () => {
      const k = await newAttr();
      const res = await whileLocked(attrRow, attrGone, [ws, k], () => run((tx) => attrs.removeInTx(tx, ctx, k)));
      expect(res).toMatchObject({ status: 'rejected', reason: { code: 'not_found' } });
    });
    it('WorkspacesService.updateSettingsInTx merges onto the settings committed meanwhile', async () => {
      const res = await whileLocked(
        `select 1 from public.workspaces where id = $1 for update`,
        `update public.workspaces set settings = settings || '{"timezone":"Asia/Tokyo"}'::jsonb where id = $1`,
        [ws],
        () => run((tx) => workspaces.updateSettingsInTx(tx, ctx, { settings: { rules: { publisherMustDiffer: true } } })),
      );
      expect(res.status).toBe('fulfilled');
      const s = JSON.parse(await settingsState()) as { timezone?: string; rules?: unknown };
      expect(s.timezone).toBe('Asia/Tokyo'); // a stale read would have dropped it
      expect(s.rules).toEqual({ publisherMustDiffer: true });
    });
    // a NEW key has no row to lock: the workspace row is what waits the creator out. Held `for no key update` so the key-share locks of the
    // FK checks of the helper's own inserts do not wait: only the helper's own workspace-row lock can
    it('RolesService.upsertInTx of a new key waits for the workspace row (no key update)', async () => {
      const k = key('role_new');
      const res = await whileLocked(`select 1 from public.workspaces where id = $1 for no key update`, null, [ws], () => run((tx) => roles.upsertInTx(tx, ctx, k, ROLE)));
      expect(res.status).toBe('fulfilled');
      expect(await roleState(k)).toContain('Dispatcher');
    });
    it('RolesService.removeInTx waits for the workspace row (no key update)', async () => {
      const k = await newRole();
      const res = await whileLocked(`select 1 from public.workspaces where id = $1 for no key update`, null, [ws], () => run((tx) => roles.removeInTx(tx, ctx, k)));
      expect(res.status).toBe('fulfilled');
      expect(await roleState(k)).toBe('');
    });
    it('AttributesService.upsertInTx of a new key waits for the workspace row (no key update)', async () => {
      const k = key('attr_new');
      const res = await whileLocked(`select 1 from public.workspaces where id = $1 for no key update`, null, [ws], () => run((tx) => attrs.upsertInTx(tx, ctx, k, ATTR)));
      expect(res.status).toBe('fulfilled');
      expect(await attrState(k)).toBe('Region|text|0');
    });
    it('AttributesService.removeInTx waits for the workspace row (no key update)', async () => {
      const k = await newAttr();
      const res = await whileLocked(`select 1 from public.workspaces where id = $1 for no key update`, null, [ws], () => run((tx) => attrs.removeInTx(tx, ctx, k)));
      expect(res.status).toBe('fulfilled');
      expect(await attrState(k)).toBe('');
    });
  });

  describe('opposite lock orders do not deadlock', () => {
    const noDeadlock = (rs: PromiseSettledResult<unknown>[]): void => {
      for (const r of rs) {
        if (r.status === 'rejected') expect(`${(r.reason as { code?: string }).code} ${(r.reason as Error).message}`).not.toMatch(/40P01|deadlock/i);
        else expect(r.status).toBe('fulfilled');
      }
    };

    it('role then attribute then settings in one transaction, against settings then attribute then role', async () => {
      const r1 = key('role_o');
      const a1 = key('attr_o');
      const a = run(async (tx) => {
        await roles.upsertInTx(tx, ctx, r1, ROLE);
        await sleep(500);
        await attrs.upsertInTx(tx, ctx, a1, ATTR);
        return workspaces.updateSettingsInTx(tx, ctx, { settings: { timezone: 'Asia/Kolkata' } });
      });
      await sleep(150);
      const b = run(async (tx) => {
        await workspaces.updateSettingsInTx(tx, ctx, { settings: { timezone: 'Asia/Dubai' } });
        await attrs.upsertInTx(tx, ctx, a1, ATTR2);
        return roles.upsertInTx(tx, ctx, r1, ROLE2);
      });
      noDeadlock(await Promise.allSettled([a, b]));
      expect(await roleState(r1)).toContain('Dispatcher');
      expect(await attrState(a1)).not.toBe('');
    });

    it('two role edits in opposite key order, composed with an attribute edit', async () => {
      const k1 = await newRole();
      const k2 = await newRole();
      const a1 = await newAttr();
      const a = run(async (tx) => {
        await roles.upsertInTx(tx, ctx, k1, ROLE2);
        await sleep(500);
        await roles.upsertInTx(tx, ctx, k2, ROLE2);
        return attrs.upsertInTx(tx, ctx, a1, ATTR2);
      });
      await sleep(150);
      const b = run(async (tx) => {
        await attrs.upsertInTx(tx, ctx, a1, ATTR);
        await roles.upsertInTx(tx, ctx, k2, ROLE);
        return roles.upsertInTx(tx, ctx, k1, ROLE);
      });
      noDeadlock(await Promise.allSettled([a, b]));
    });

    it('a role removal against a publish (the version row for update, then the workflow row for update)', async () => {
      const k = await newRole();
      const wf = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
      const publishing = (async () => {
        const c = await adminClient();
        try {
          await c.query('begin');
          await c.query(`select 1 from public.workflow_versions where workspace_id = $1 and id = $2 for update`, [ws, wf.versionId]);
          await sleep(700);
          await c.query(`select 1 from public.workflows where workspace_id = $1 and id = $2 for update`, [ws, wf.id]);
          await c.query('commit');
        } catch (e) {
          await c.query('rollback').catch(() => undefined);
          throw e;
        } finally {
          c.release();
        }
      })();
      await sleep(150);
      noDeadlock(await Promise.allSettled([publishing, run((tx) => roles.removeInTx(tx, ctx, k))]));
      expect(await roleState(k)).toBe('');
    });
  });
  describe('no lock upgrade against a concurrent child insert (key share on the workspace row)', () => {
    // an invitation accept inserts a workspace_members row (KEY SHARE on the workspace row), then reads the attribute definitions: if the
    // composed transaction upgraded its workspace lock to `for update` it would wait for that key share while the other waits for the attribute row
    const composedVsChildInsert = async (second: (tx: Tx, attrKey: string) => Promise<unknown>): Promise<void> => {
      const k = await newAttr();
      const c = await adminClient();
      let other: Promise<unknown> = Promise.resolve();
      try {
        await c.query('begin');
        const composed = run(async (tx) => {
          await attrs.upsertInTx(tx, ctx, k, ATTR2); // workspace row no key update + the attribute row
          await sleep(800);
          return second(tx, k);
        });
        await sleep(200);
        await c.query(`select 1 from public.workspaces where id = $1 for key share`, [ws]);
        other = c.query(`select 1 from public.workspace_attributes where workspace_id = $1 and key = $2 for share`, [ws, k]).then(() => c.query('commit'));
        const rs = await Promise.allSettled([composed, other]);
        for (const r of rs) {
          if (r.status === 'rejected') expect(`${(r.reason as { code?: string }).code} ${(r.reason as Error).message}`).not.toMatch(/40P01|deadlock/i);
          else expect(r.status).toBe('fulfilled');
        }
      } finally {
        await c.query('rollback').catch(() => undefined);
        c.release();
      }
    };
    it('an attribute edit then a settings update, against a child insert that then wants the attribute row', async () => {
      await composedVsChildInsert((tx) => workspaces.updateSettingsInTx(tx, ctx, { settings: { timezone: 'Asia/Kolkata' } }));
    });
    it('a slug change racing a holder of the key share that then wants the workspace row (private.workspace_key_create shape)', async () => {
      const before = (await adminSql(`select slug from public.workspaces where id = $1`, [ws]))[0].slug as string;
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query(`select 1 from public.workspaces where id = $1 for key share`, [ws]); // a child insert, or the key helper's first step
        const update = run((tx) => workspaces.updateSettingsInTx(tx, ctx, { slug: `${before}-x${Date.now() % 100000}` }));
        await sleep(400);
        const other = c.query(`select 1 from public.workspaces where id = $1 for no key update`, [ws]).then(() => c.query('commit')); // key_create's lock
        const rs = await Promise.allSettled([update, other]);
        for (const r of rs) {
          if (r.status === 'rejected') expect(`${(r.reason as { code?: string }).code} ${(r.reason as Error).message}`).not.toMatch(/40P01|deadlock/i);
          else expect(r.status).toBe('fulfilled');
        }
      } finally {
        await c.query('rollback').catch(() => undefined);
        c.release();
        await adminSql(`update public.workspaces set slug = $2 where id = $1`, [ws, before]);
      }
    });
  });

  describe('role removal hands back the access-cache invalidation as post-commit work', () => {
    const cacheCtx = (): RequestContext & { accessCache: Map<string, Promise<never>> } => ({ requestId: 'req-cache', actor: null, accessCache: new Map([['t', Promise.resolve(undefined as never)]]) });
    it('non-empty post; cache untouched before the commit and after a rollback; cleared after the commit', async () => {
      const k = await newRole();
      const rc = cacheCtx();
      const handed: PostCommit[] = [];
      await expect(
        runWithRequestContext(rc, () =>
          run(async (tx) => {
            handed.push(...(await roles.removeInTx(tx, ctx, k)).post);
            throw boom;
          }),
        ),
      ).rejects.toThrow('last step failed');
      expect(handed.length).toBeGreaterThan(0);
      expect(rc.accessCache.size).toBe(1); // rolled back: nobody ran it
      const post = await runWithRequestContext(rc, () => run(async (tx) => (await roles.removeInTx(tx, ctx, k)).post));
      expect(rc.accessCache.size).toBe(1); // committed, but not run yet
      await runWithRequestContext(rc, () => runPostCommit(post));
      expect(rc.accessCache.size).toBe(0);
    });
    it('the public remove clears the request cache after the commit', async () => {
      const k = await newRole();
      const rc = cacheCtx();
      await runWithRequestContext(rc, () => roles.remove(ctx, k));
      expect(rc.accessCache.size).toBe(0);
    });
    it('upsertInTx changes no access rows and hands back no post-commit work', async () => {
      const k = await newRole();
      expect((await run((tx) => roles.upsertInTx(tx, ctx, k, ROLE2))).post).toEqual([]);
    });
  });

});
