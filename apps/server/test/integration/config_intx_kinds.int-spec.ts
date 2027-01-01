// The form, function and rule operations compose inside ONE caller-owned transaction (their `…InTx` helpers): no permission check,
// everything rolls back with the caller. The first caller is the config apply. Fictional data only.
import type { RuleDraftSaveRequest, SaveFunctionVersionRequest, TypeSchema } from '@wb/types';
import { randomUUID } from 'node:crypto';
import type { PostCommit } from '../../src/common/post-commit';
import { runPostCommit } from '../../src/common/post-commit';
import { systemContext, type TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { withRole } from '../../src/modules/tables/ddl/ddl-executor';
import { FormsService } from '../../src/modules/forms/forms.service';
import { FunctionsService } from '../../src/modules/functions/functions.service';
import { RulesService } from '../../src/modules/rules/rules.service';
import { createTestApp, type TestApp } from '../support/app';
import { daysFromToday } from '../support/dates';
import { adminClient, adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeForm, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

type Tx = Parameters<Parameters<DbService['withDdl']>[2]>[0];

const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const FN: SaveFunctionVersionRequest = { inputSchema: obj, outputSchema: obj, code: '(i) => ({})', tests: [{ name: 'empty', input: {}, expect: {} }] };
const FUEL: RuleDraftSaveRequest = {
  inputs: { visit_km: { type: 'number', required: true } },
  params: { base_km_per_day: { type: 'number', value: 15 }, rate_per_km: { type: 'currency', value: 5 } },
  body: { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }] },
  output: { type: 'currency' },
  tests: [{ name: '185 km', input: { visit_km: 185 }, expect: 1000 }],
};
const FORM_DEF = {
  schema_version: 3,
  settings: { store_at: null, submit_label: 'Send', layout: 'single' },
  sections: [{ id: 's1', title: 'Vendor', description: null, columns: 1, visible_if: null, fields: [{ key: 'name', type: 'text', label: 'Name', required: true }] }],
  actions: [],
};
const PAST = '2020-01-01';
const FUTURE = daysFromToday(730);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('[platform] form, function and rule helpers inside one withDdl transaction', () => {
  let t: TestApp;
  let db: DbService;
  let forms: FormsService;
  let functions: FunctionsService;
  let rules: RulesService;
  let ws: string;
  let ctx: TenantContext;
  let sys: TenantContext;
  let n = 0;
  const key = (base: string): string => `${base}_${++n}`;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    forms = t.app.get(FormsService);
    functions = t.app.get(FunctionsService);
    rules = t.app.get(RulesService);
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'req-cfg-kinds' };
    // The rule publish guard (0001 guard_rule_version) refuses a null `published_by`, so the applying user's id is carried here
    sys = { ...systemContext(ws, 'req-cfg-kinds-sys'), actor: { kind: 'system', userId: SEED.users.alice, roles: [], attributes: {} } };
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const count = async (table: 'functions' | 'rules' | 'forms', k: string): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*)::text n from public.${table} where workspace_id = $1 and key = $2`, [ws, k]))[0].n);
  // the config apply's shape: one withDdl transaction, metadata writes as the app role (RLS applies)
  const run = <T>(fn: (tx: Tx) => Promise<T>, c: TenantContext = ctx): Promise<T> => db.withDdl(c, null, (tx) => withRole(tx, 'wb_app', () => fn(tx)));
  const boom = new Error('last step failed');

  /** Rolls `act` back (a throw after it) and commits it; `observe` must show no change after the first and a change after the second. */
  const rollbackThenCommit = async (act: (tx: Tx) => Promise<unknown>, observe: () => Promise<string>, c: TenantContext = ctx): Promise<void> => {
    const before = await observe();
    await expect(run(async (tx) => { await act(tx); throw boom; }, c)).rejects.toThrow('last step failed');
    expect(await observe()).toBe(before);
    await run(act, c);
    expect(await observe()).not.toBe(before);
  };

  // --- fixtures (made over HTTP / SQL, outside the transactions under test) ---
  const fnDraft = async (content: SaveFunctionVersionRequest = FN): Promise<{ functionId: string; versionId: string }> => {
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: key('fn'), name: 'F' })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    expect((await as('alice').put(`/v1/function-versions/${d.id}`).send(content)).status).toBe(200);
    return { functionId: f.id, versionId: d.id };
  };
  const fnState = async (versionId: string): Promise<string> => {
    const r = (await adminSql<{ status: string; code: string }>(`select status, code from public.function_versions where workspace_id = $1 and id = $2`, [ws, versionId]))[0];
    return `${r.status}|${r.code}`;
  };
  const ruleDraft = async (body: RuleDraftSaveRequest = FUEL): Promise<string> => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: key('rule'), name: 'R', kind: 'expression' });
    expect(r.status).toBe(201);
    const id = (r.body as { rule: { id: string } }).rule.id;
    expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body)).status).toBe(200);
    return id;
  };
  const ruleState = async (id: string): Promise<string> =>
    (await adminSql<{ s: string }>(
      `select coalesce(string_agg(v.status || ':' || coalesce(v.version_no::text, '-'), ',' order by v.status, v.version_no), '') || '|' || coalesce(max(r.archived_at)::text, '') s
         from public.rules r left join public.rule_versions v on v.workspace_id = r.workspace_id and v.rule_id = r.id where r.workspace_id = $1 and r.id = $2`,
      [ws, id],
    ))[0].s;
  const auditCount = async (action: string, targetId: string): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*)::text n from public.audit_log where workspace_id = $1 and action = $2 and target_id = $3`, [ws, action, targetId]))[0].n);
  const formState = async (formId: string): Promise<string> =>
    (await adminSql<{ s: string }>(
      `select coalesce(string_agg(v.status || ':' || md5(v.definition::text), ',' order by v.version), '') || '|' || coalesce(max(f.archived_at)::text, '') || '|' || coalesce(max(f.published_version_id::text), '') s
         from public.forms f left join public.form_versions v on v.workspace_id = f.workspace_id and v.form_id = f.id where f.workspace_id = $1 and f.id = $2`,
      [ws, formId],
    ))[0].s;

  /** One function (prechecked), one rule and one form, all created and published on `tx`; returns the post-commit work. */
  const steps = async (tx: Tx, report: Awaited<ReturnType<FunctionsService['precheckContent']>>, keys: { fn: string; rule: string; form: string }): Promise<PostCommit[]> => {
    const fn = await functions.createInTx(tx, ctx, { key: keys.fn, name: 'F' });
    const dv = await functions.draftInTx(tx, ctx, fn.id);
    await functions.saveInTx(tx, ctx, dv.id, FN);
    const pub = await functions.publishPrecheckedInTx(tx, ctx, dv.id, report);
    expect(pub.status).toBe('published');
    const rule = await rules.createInTx(tx, ctx, { key: keys.rule, name: 'R', kind: 'expression' });
    await rules.saveDraftInTx(tx, ctx, rule.rule.id, FUEL);
    expect((await rules.publishInTx(tx, ctx, rule.rule.id, { effectiveFrom: PAST })).status).toBe('published');
    const form = await forms.createInTx(tx, ctx, { key: keys.form, name: 'Pickup' });
    await forms.saveInTx(tx, ctx, form.draftVersionId!, { definition: FORM_DEF } as never);
    expect((await forms.publishInTx(tx, ctx, form.draftVersionId!)).status).toBe('published');
    return [];
  };

  it('a function (prechecked), a rule and a form created inside one withDdl commit together, and roll back together when the last throws', async () => {
    const ran: string[] = [];
    const marker = (name: string): PostCommit => ({ name, run: async () => void ran.push(name) });
    const report = await functions.precheckContent(FN); // the sandbox runs BEFORE the transaction
    expect(report.ok).toBe(true);

    const k1 = { fn: key('fn_a'), rule: key('rule_a'), form: key('form_a') };
    await expect(
      run(async (tx) => {
        const post = [...(await steps(tx, report, k1)), marker('rolled-back')];
        void post; // never handed to runPostCommit: the transaction did not commit
        throw boom;
      }),
    ).rejects.toThrow('last step failed');
    expect([await count('functions', k1.fn), await count('rules', k1.rule), await count('forms', k1.form)]).toEqual([0, 0, 0]);
    expect(ran).toEqual([]);

    const k2 = { fn: key('fn_b'), rule: key('rule_b'), form: key('form_b') };
    const post = await run(async (tx) => [...(await steps(tx, report, k2)), marker('committed')]);
    expect([await count('functions', k2.fn), await count('rules', k2.rule), await count('forms', k2.form)]).toEqual([1, 1, 1]);
    expect(ran).toEqual([]);
    expect((await runPostCommit(post)).every((r) => r.ok)).toBe(true);
    expect(ran).toEqual(['committed']);
    const published = await adminSql<{ n: string }>(
      `select (select count(*) from public.function_versions v join public.functions f on f.id = v.function_id and f.workspace_id = v.workspace_id where f.workspace_id = $1 and f.key = $2 and v.status = 'published')
            + (select count(*) from public.rule_versions v join public.rules r on r.id = v.rule_id and r.workspace_id = v.workspace_id where r.workspace_id = $1 and r.key = $3 and v.status = 'published')
            + (select count(*) from public.form_versions v join public.forms f on f.id = v.form_id and f.workspace_id = v.workspace_id where f.workspace_id = $1 and f.key = $4 and v.status = 'published') as n`,
      [ws, k2.fn, k2.rule, k2.form],
    );
    expect(published[0].n).toBe('3');
  });

  describe('every entry point commits and rolls back', () => {
    it('FormsService.createInTx', async () => {
      const k = key('form_c');
      await rollbackThenCommit((tx) => forms.createInTx(tx, ctx, { key: k, name: 'Pickup' }), async () => String(await count('forms', k)));
    });
    it('FormsService.saveInTx', async () => {
      const f = await makeForm(ws);
      await rollbackThenCommit((tx) => forms.saveInTx(tx, ctx, f.versionId, { definition: { ...FORM_DEF, settings: { ...FORM_DEF.settings, submit_label: 'Go' } } } as never), () => formState(f.formId));
    });
    it('FormsService.publishInTx', async () => {
      const f = await makeForm(ws, { definition: FORM_DEF as never });
      await rollbackThenCommit((tx) => forms.publishInTx(tx, ctx, f.versionId), () => formState(f.formId));
    });
    it('FormsService.archiveInTx', async () => {
      const f = await makeForm(ws);
      await rollbackThenCommit((tx) => forms.archiveInTx(tx, ctx, f.formId), () => formState(f.formId));
    });

    it('FunctionsService.createInTx', async () => {
      const k = key('fn_c');
      await rollbackThenCommit((tx) => functions.createInTx(tx, ctx, { key: k, name: 'F' }), async () => String(await count('functions', k)));
    });
    it('FunctionsService.draftInTx', async () => {
      const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: key('fn_d'), name: 'F' })).body as { id: string };
      const versions = async () => String((await adminSql<{ n: string }>(`select count(*)::text n from public.function_versions where workspace_id = $1 and function_id = $2`, [ws, f.id]))[0].n);
      await rollbackThenCommit((tx) => functions.draftInTx(tx, ctx, f.id), versions);
    });
    it('FunctionsService.saveInTx', async () => {
      const f = await fnDraft();
      await rollbackThenCommit((tx) => functions.saveInTx(tx, ctx, f.versionId, { ...FN, code: '(i) => ({ a: 1 })' }), () => fnState(f.versionId));
    });
    it('FunctionsService.publishPrecheckedInTx', async () => {
      const f = await fnDraft();
      const report = await functions.precheckContent(FN);
      await rollbackThenCommit((tx) => functions.publishPrecheckedInTx(tx, ctx, f.versionId, report), () => fnState(f.versionId));
    });

    it('RulesService.createInTx', async () => {
      const k = key('rule_c');
      await rollbackThenCommit((tx) => rules.createInTx(tx, ctx, { key: k, name: 'R', kind: 'expression' }), async () => String(await count('rules', k)));
    });
    it('RulesService.saveDraftInTx', async () => {
      const id = await ruleDraft();
      const draftHash = async () => (await adminSql<{ h: string }>(`select content_hash h from public.rule_versions where workspace_id = $1 and rule_id = $2 and status = 'draft'`, [ws, id]))[0].h;
      await rollbackThenCommit((tx) => rules.saveDraftInTx(tx, ctx, id, { ...FUEL, tests: [...FUEL.tests, { name: 'zero', input: { visit_km: 0 }, expect: 75 }] }), draftHash);
    });
    it('RulesService.publishInTx', async () => {
      const id = await ruleDraft();
      await rollbackThenCommit((tx) => rules.publishInTx(tx, ctx, id, { effectiveFrom: PAST }), () => ruleState(id));
    });
    it('RulesService.retireInTx', async () => {
      const id = await ruleDraft();
      expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: FUTURE })).status).toBe(201);
      await rollbackThenCommit((tx) => rules.retireInTx(tx, ctx, id, 1), () => ruleState(id));
    });
    it('RulesService.archiveInTx', async () => {
      const id = await ruleDraft();
      await rollbackThenCommit((tx) => rules.archiveInTx(tx, ctx, id), () => ruleState(id));
      expect(await auditCount('rule.archived', id)).toBe(1); // the rolled-back attempt left no audit row
    });
  });

  describe('a second transaction changing the object while the first waits for the lock: the first sees fresh state', () => {
    /** Holds `lockSql` in a second transaction, starts `act`, checks it is waiting, then runs `changeSql` and commits. */
    const whileLocked = async <T>(lockSql: string, changeSql: string, params: unknown[], act: () => Promise<T>): Promise<PromiseSettledResult<T>> => {
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query(lockSql, params);
        const p = act();
        const settled = Promise.allSettled([p]);
        expect(await Promise.race([settled.then(() => 'done'), sleep(600).then(() => 'waiting')])).toBe('waiting');
        await c.query(changeSql, params);
        await c.query('commit');
        return (await settled)[0];
      } catch (e) {
        await c.query('rollback').catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
    };

    it('FormsService.publishInTx sees the form archived meanwhile', async () => {
      const f = await makeForm(ws, { definition: FORM_DEF as never });
      const r = await whileLocked(
        `select 1 from public.forms where workspace_id = $1 and id = $2 for update`,
        `update public.forms set archived_at = now() where workspace_id = $1 and id = $2`,
        [ws, f.formId],
        () => run((tx) => forms.publishInTx(tx, ctx, f.versionId)),
      );
      expect(r).toMatchObject({ status: 'rejected', reason: { code: 'conflict' } });
    });
    it('FormsService.archiveInTx waits, then keeps the archive stamp the other transaction set', async () => {
      const f = await makeForm(ws);
      const r = await whileLocked(
        `select 1 from public.forms where workspace_id = $1 and id = $2 for update`,
        `update public.forms set archived_at = '2020-01-02T03:04:05Z' where workspace_id = $1 and id = $2`,
        [ws, f.formId],
        () => run((tx) => forms.archiveInTx(tx, ctx, f.formId)),
      );
      expect(r).toMatchObject({ status: 'fulfilled', value: { archivedAt: '2020-01-02T03:04:05.000Z' } });
    });
    it('FormsService.saveInTx sees the version published meanwhile', async () => {
      const f = await makeForm(ws, { definition: FORM_DEF as never });
      const r = await whileLocked(
        `select 1 from public.form_versions where workspace_id = $1 and id = $2 for update`,
        `update public.form_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`,
        [ws, f.versionId],
        () => run((tx) => forms.saveInTx(tx, ctx, f.versionId, { definition: { ...FORM_DEF, settings: { ...FORM_DEF.settings, submit_label: 'Late' } } } as never)),
      );
      expect(r).toMatchObject({ status: 'rejected', reason: { code: 'not_draft' } });
    });
    it('FunctionsService.publishPrecheckedInTx sees the content changed meanwhile and refuses the old report', async () => {
      const f = await fnDraft();
      const report = await functions.precheckContent(FN);
      const r = await whileLocked(
        `select 1 from public.function_versions where workspace_id = $1 and id = $2 for update`,
        `update public.function_versions set code = '(i) => ({ other: 1 })' where workspace_id = $1 and id = $2`,
        [ws, f.versionId],
        () => run((tx) => functions.publishPrecheckedInTx(tx, ctx, f.versionId, report)),
      );
      expect(r).toMatchObject({ status: 'rejected', reason: { code: 'conflict', details: { reason: 'report_mismatch' } } });
      expect(await fnState(f.versionId)).toBe('draft|(i) => ({ other: 1 })');
    });
    it('RulesService.publishInTx sees the rule archived meanwhile', async () => {
      const id = await ruleDraft();
      const r = await whileLocked(
        `select 1 from public.rules where workspace_id = $1 and id = $2 for update`,
        `update public.rules set archived_at = now() where workspace_id = $1 and id = $2`,
        [ws, id],
        () => run((tx) => rules.publishInTx(tx, ctx, id, { effectiveFrom: PAST })),
      );
      expect(r).toMatchObject({ status: 'rejected', reason: { code: 'conflict', details: { reason: 'archived' } } });
    });
    it('RulesService.retireInTx sees the version retired meanwhile', async () => {
      const id = await ruleDraft();
      expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: FUTURE })).status).toBe(201);
      const r = await whileLocked(
        `select 1 from public.rules where workspace_id = $1 and id = $2 for update`,
        `update public.rule_versions set status = 'retired' where workspace_id = $1 and rule_id = $2`,
        [ws, id],
        () => run((tx) => rules.retireInTx(tx, ctx, id, 1)),
      );
      expect(r).toMatchObject({ status: 'rejected', reason: { code: 'conflict', details: { reason: 'not_published' } } });
      expect(await auditCount('rule.retired', id)).toBe(0);
    });
    it('FunctionsService.saveInTx sees the version published meanwhile', async () => {
      const f = await fnDraft();
      const r = await whileLocked(
        `select 1 from public.function_versions where workspace_id = $1 and id = $2 for update`,
        `update public.function_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`,
        [ws, f.versionId],
        () => run((tx) => functions.saveInTx(tx, ctx, f.versionId, { ...FN, code: '(i) => ({ late: 1 })' })),
      );
      expect(r).toMatchObject({ status: 'rejected', reason: { code: 'not_draft' } });
      expect(await fnState(f.versionId)).toBe('published|(i) => ({})');
    });
    it('FunctionsService.draftInTx waits, then returns the draft the other transaction made', async () => {
      const fn = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: key('fn_w'), name: 'F' })).body as { id: string };
      const r = await whileLocked(
        `select 1 from public.functions where workspace_id = $1 and id = $2 for update`,
        `insert into public.function_versions (workspace_id, function_id, version, status, input_schema, output_schema, code, tests)
           select workspace_id, id, 1, 'draft', '{"type":"object","x-wb-type":"object","properties":{}}', '{"type":"object","x-wb-type":"object","properties":{}}', '(i) => ({ other: 1 })', '[]' from public.functions where workspace_id = $1 and id = $2`,
        [ws, fn.id],
        () => run((tx) => functions.draftInTx(tx, ctx, fn.id)),
      );
      expect(r).toMatchObject({ status: 'fulfilled', value: { code: '(i) => ({ other: 1 })', version: 1 } });
    });
    it('RulesService.saveDraftInTx sees the rule archived meanwhile', async () => {
      const id = await ruleDraft();
      const r = await whileLocked(
        `select 1 from public.rules where workspace_id = $1 and id = $2 for update`,
        `update public.rules set archived_at = now() where workspace_id = $1 and id = $2`,
        [ws, id],
        () => run((tx) => rules.saveDraftInTx(tx, ctx, id, FUEL)),
      );
      expect(r).toMatchObject({ status: 'rejected', reason: { code: 'conflict' } });
    });
    it('RulesService.archiveInTx sees the rule archived meanwhile and does not audit it a second time', async () => {
      const id = await ruleDraft();
      const r = await whileLocked(
        `select 1 from public.rules where workspace_id = $1 and id = $2 for update`,
        `update public.rules set archived_at = now() where workspace_id = $1 and id = $2`,
        [ws, id],
        () => run((tx) => rules.archiveInTx(tx, ctx, id)),
      );
      expect(r).toMatchObject({ status: 'fulfilled' });
      expect(await auditCount('rule.archived', id)).toBe(0);
    });
  });

  describe('opposite lock orders do not deadlock', () => {
    const noDeadlock = (r: PromiseSettledResult<unknown>): void => {
      if (r.status === 'rejected') expect(`${(r.reason as { code?: string }).code} ${(r.reason as Error).message}`).not.toMatch(/40P01|deadlock/i);
    };

    it('forms: saveInTx then publishInTx in one transaction, against a publish of the same version started in between', async () => {
      const f = await makeForm(ws, { definition: FORM_DEF as never });
      const a = run(async (tx) => {
        await forms.saveInTx(tx, ctx, f.versionId, { definition: FORM_DEF } as never);
        await sleep(500);
        return forms.publishInTx(tx, ctx, f.versionId);
      });
      await sleep(150);
      const b = run((tx) => forms.publishInTx(tx, ctx, f.versionId));
      const [ra, rb] = await Promise.allSettled([a, b]);
      noDeadlock(ra);
      noDeadlock(rb);
      expect(ra.status).toBe('fulfilled');
      if (rb.status === 'rejected') expect(rb.reason).toMatchObject({ code: 'not_draft' });
      expect(await formState(f.formId)).toMatch(/^published:/);
    });

    it('functions: draftInTx, saveInTx then publishPrecheckedInTx in one transaction, against a publish of the same draft started in between', async () => {
      const f = await fnDraft();
      const report = await functions.precheckContent(FN);
      const a = run(async (tx) => {
        await functions.draftInTx(tx, ctx, f.functionId);
        await sleep(500);
        await functions.saveInTx(tx, ctx, f.versionId, FN);
        return functions.publishPrecheckedInTx(tx, ctx, f.versionId, report);
      });
      await sleep(150);
      const b = run((tx) => functions.publishPrecheckedInTx(tx, ctx, f.versionId, report));
      const [ra, rb] = await Promise.allSettled([a, b]);
      noDeadlock(ra);
      noDeadlock(rb);
      expect(ra.status).toBe('fulfilled');
      if (rb.status === 'rejected') expect(rb.reason).toMatchObject({ code: 'not_draft' });
      expect((await fnState(f.versionId)).startsWith('published|')).toBe(true);
    });
  });

  describe('publishPrecheckedInTx', () => {
    it('refuses a report produced for other content, and publishes nothing', async () => {
      const f = await fnDraft();
      const stale = await functions.precheckContent(FN);
      // the draft changed after the tests ran
      expect((await as('alice').put(`/v1/function-versions/${f.versionId}`).send({ ...FN, code: '(i) => ({ changed: true })', tests: [{ name: 'empty', input: {}, expect: { changed: true } }] })).status).toBe(200);
      await expect(run((tx) => functions.publishPrecheckedInTx(tx, ctx, f.versionId, stale))).rejects.toMatchObject({ code: 'conflict', details: { reason: 'report_mismatch' } });
      expect(await fnState(f.versionId)).toBe('draft|(i) => ({ changed: true })');
    });
    it('refuses a report with a made-up hash or none, and a report that is not ok', async () => {
      const f = await fnDraft();
      const good = await functions.precheckContent(FN);
      for (const bad of [{ ...good, contentHash: 'f'.repeat(64) }, { ok: true, results: [] }, { ...good, contentHash: undefined }]) {
        await expect(run((tx) => functions.publishPrecheckedInTx(tx, ctx, f.versionId, bad as never))).rejects.toMatchObject({ code: 'conflict', details: { reason: 'report_mismatch' } });
      }
      await expect(run((tx) => functions.publishPrecheckedInTx(tx, ctx, f.versionId, { ...good, ok: false }))).rejects.toMatchObject({ code: 'tests_failed' });
      expect(await fnState(f.versionId)).toBe('draft|(i) => ({})');
    });
    it('a failing test is reported by the precheck, not hidden', async () => {
      const failing = await functions.precheckContent({ ...FN, tests: [{ name: 'wrong', input: {}, expect: { never: 1 } }] });
      expect(failing.ok).toBe(false);
    });
  });

  describe('publishInTx four-eyes', () => {
    const setting = (on: boolean) =>
      adminSql(on ? `update workspaces set settings = jsonb_set(coalesce(settings, '{}'), '{rules}', '{"publisherMustDiffer": true}') where id = $1` : `update workspaces set settings = settings - 'rules' where id = $1`, [ws]);
    afterEach(() => setting(false));

    it('four-eyes always applies: the former publisherMustDiffer option is not honoured, for a user or a system context', async () => {
      await setting(true);
      // alice edited the draft: with the setting on she cannot publish it, whatever she passes
      const a = await ruleDraft();
      await expect(run((tx) => rules.publishInTx(tx, ctx, a, { effectiveFrom: PAST }))).rejects.toMatchObject({ code: 'four_eyes' });
      // @ts-expect-error the option no longer exists
      await expect(run((tx) => rules.publishInTx(tx, ctx, a, { effectiveFrom: PAST }, { publisherMustDiffer: false }))).rejects.toMatchObject({ code: 'four_eyes' });
      // @ts-expect-error the option no longer exists
      await expect(run((tx) => rules.publishInTx(tx, sys, a, { effectiveFrom: PAST }, { publisherMustDiffer: false }), sys)).rejects.toMatchObject({ code: 'four_eyes' });
      expect(await ruleState(a)).toMatch(/^draft:-\|/);
      expect(await auditCount('rule.published', a)).toBe(0);
    });

    it('with the setting off a draft the publisher edited is published, and no exemption is audited', async () => {
      await setting(false);
      const a = await ruleDraft();
      await run((tx) => rules.publishInTx(tx, sys, a, { effectiveFrom: PAST }), sys);
      expect(await auditCount('rule.published', a)).toBe(1);
      expect(await auditCount('rule.publisher_exempted', a)).toBe(0);
    });
  });

  describe('the transaction must have been opened for the context workspace', () => {
    it('form, function and rule helpers throw TxWorkspaceMismatchError and write nothing', async () => {
      const other: TenantContext = { ...ctx, workspaceId: '00000000-0000-4000-8000-0000000000aa' };
      const mismatch = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ name: 'TxWorkspaceMismatchError', code: 'internal' });
      const fk = key('form_mm');
      const fnk = key('fn_mm');
      const rk = key('rule_mm');
      const fd = await fnDraft();
      const rd = await ruleDraft();
      await mismatch(run((tx) => forms.createInTx(tx, other, { key: fk, name: 'F', description: null } as never)));
      await mismatch(run((tx) => forms.saveInTx(tx, other, randomUUID(), { definition: FORM_DEF } as never)));
      await mismatch(run((tx) => forms.publishInTx(tx, other, randomUUID())));
      await mismatch(run((tx) => forms.archiveInTx(tx, other, randomUUID())));
      await mismatch(run((tx) => functions.createInTx(tx, other, { key: fnk, name: 'F' } as never)));
      await mismatch(run((tx) => functions.draftInTx(tx, other, fd.functionId)));
      await mismatch(run((tx) => functions.saveInTx(tx, other, fd.versionId, { ...FN, code: '(i) => ({ changed: true })' })));
      await mismatch(run(async (tx) => functions.publishPrecheckedInTx(tx, other, fd.versionId, {} as never)));
      await mismatch(run((tx) => rules.createInTx(tx, other, { key: rk, name: 'R', kind: 'expression' } as never)));
      await mismatch(run((tx) => rules.saveDraftInTx(tx, other, rd, FUEL)));
      await mismatch(run((tx) => rules.archiveInTx(tx, other, rd)));
      await mismatch(run(async (tx) => rules.publishInTx(tx, other, rd, { effectiveFrom: FUTURE })));
      await mismatch(run(async (tx) => rules.retireInTx(tx, other, rd, 1)));
      expect(await count('forms', fk)).toBe(0);
      expect(await count('functions', fnk)).toBe(0);
      expect(await count('rules', rk)).toBe(0);
      expect(await fnState(fd.versionId)).toMatch(/^draft\|/);
      expect(await ruleState(rd)).not.toMatch(/archived|\d{4}-\d\d-\d\d$/);
    });
  });

});
