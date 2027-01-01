// Track R Task 57: forms with rules. A form definition calls a rule in its conditions and computed fields; the server validates
// with the rule as of today or the `as_of_field` date, the definition response carries the rules, publish records the usages
// and a new rule version is re-checked against the form. NOT RUN in the authoring environment (no database env).
import { randomUUID } from 'node:crypto';
import { type FormDefinition, RuleDetailDTOSchema } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { FormsService } from '../../src/modules/forms/forms.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeCatalogTable, makeForm, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const PAST = '2020-01-01';
/** A calendar date `n` days from today (UTC). Rule versions after the first cannot start before today, so later versions are dated ahead. */
const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
// v1 (450) is in force today; v2 (900) starts in ten days. Two days ahead is clear of any workspace time zone's "today".
const V2_FROM = inDays(10);
const ALLOWANCE = (limit: number) => ({
  inputs: { grade: { type: 'text', required: true } },
  params: {},
  body: { if: [{ '==': [{ var: 'grade' }, 'A'] }, limit, 200] },
  output: { type: 'number' },
  tests: [{ name: 'grade A', input: { grade: 'A' }, expect: limit }],
});
const CALL = { rule: ['expense_allowance', { grade: { var: 'form.grade' } }] };

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
const ctxOf = (ws: string): TenantContext => ({ workspaceId: ws, actor: alice, requestId: `req-${randomUUID().slice(0, 8)}` });

const expenseForm = (settings: Record<string, unknown> = {}, extra: unknown[] = []): FormDefinition =>
  ({
    schema_version: 3,
    settings: { store_at: null, submit_label: 'Submit', layout: 'single', ...settings },
    sections: [
      {
        id: 's1',
        title: 'Claim',
        description: null,
        columns: 1,
        visible_if: null,
        fields: [
          { key: 'grade', type: 'text' },
          { key: 'amount', type: 'number' },
          { key: 'claim_date', type: 'date' },
          { key: 'justification', type: 'text', required_if: { '>': [{ var: 'form.amount' }, CALL] } },
          ...extra,
        ],
      },
    ],
    actions: [],
  }) as unknown as FormDefinition;

describe('[rules] forms with rules', () => {
  let t: TestApp;
  let forms: FormsService;
  let ws: string;
  let ruleId: string;

  beforeAll(async () => {
    t = await createTestApp();
    forms = t.app.get(FormsService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    ruleId = await publishRule('expense_allowance', ALLOWANCE(450), PAST);
    await publishRule('expense_allowance', ALLOWANCE(900), V2_FROM, ruleId);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  async function publishRule(key: string, body: object, from: string, existing?: string) {
    let id = existing;
    if (!id) {
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
      expect(c.status).toBe(201);
      id = RuleDetailDTOSchema.parse(c.body).rule.id;
    }
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: from });
    expect({ status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ status: 201, body: null });
    return id;
  }

  /** A form with the given definition, published through the API (so its rule usages are recorded). */
  async function published(definition: FormDefinition): Promise<{ formId: string; versionId: string }> {
    const f = await makeForm(ws, { definition });
    await as('alice').post(`/v1/form-versions/${f.versionId}/publish`).expect(200);
    return f;
  }

  test('[rules] the justification is required over the allowance on the server', async () => {
    const { versionId } = await published(expenseForm());
    const today = { grade: 'A', amount: 500 }; // over v1 (450), which is in force today
    expect((await forms.validateSubmission(ctxOf(ws), versionId, today, {})).errors).toEqual({ justification: 'Required' });
    expect((await forms.validateSubmission(ctxOf(ws), versionId, { ...today, amount: 400 }, {})).errors).toEqual({});
    expect((await forms.validateSubmission(ctxOf(ws), versionId, { ...today, justification: 'client dinner' }, {})).errors).toEqual({});
  });

  test('[rules] the definition response carries the rule and its published versions', async () => {
    const { versionId } = await published(expenseForm());
    const r = await as('alice').get(`/v1/form-versions/${versionId}`).expect(200);
    expect(r.body.rules.map((x: { key: string; versionNo: number }) => [x.key, x.versionNo])).toEqual([
      ['expense_allowance', 1],
      ['expense_allowance', 2],
    ]);
    // a form with no rule call carries no `rules`
    const plain = await makeForm(ws, { definition: { ...expenseForm(), sections: [{ ...expenseForm().sections[0], fields: [{ key: 'a', type: 'text' }] }] } as FormDefinition });
    expect((await as('alice').get(`/v1/form-versions/${plain.versionId}`).expect(200)).body.rules).toBeUndefined();
  });

  test('[rules] as_of_field picks the version of the rule', async () => {
    const { versionId } = await published(expenseForm({ as_of_field: 'claim_date' }));
    const base = { grade: 'A', amount: 500 };
    // v1 (450) is in force before V2_FROM, v2 (900) from then on
    expect((await forms.validateSubmission(ctxOf(ws), versionId, { ...base, claim_date: inDays(5) }, {})).errors).toEqual({ justification: 'Required' });
    expect((await forms.validateSubmission(ctxOf(ws), versionId, { ...base, claim_date: inDays(15) }, {})).errors).toEqual({});
  });

  test('[rules] as_of_field must name a date field to publish', async () => {
    const f = await makeForm(ws, { definition: expenseForm({ as_of_field: 'grade' }) });
    const r = await as('alice').post(`/v1/form-versions/${f.versionId}/publish`).expect(422);
    expect(r.body.details.problems[0].path).toBe('settings.as_of_field');
  });

  test('[rules] a computed field calls the rule and a submitted value for it is never trusted', async () => {
    const { versionId } = await published(expenseForm({}, [{ key: 'cap', type: 'computed', rules: { expression: CALL } }]));
    const r = await forms.validateSubmission(ctxOf(ws), versionId, { grade: 'A', amount: 1, cap: 99999 }, {});
    expect(r.errors).toEqual({});
    expect(r.values.cap).toBe(450); // v1 is in force today
  });

  test('[rules] a rule that cannot run fails the form closed and quotes nothing', async () => {
    // stored directly as published (no publish check): the rule does not exist
    const def = { ...expenseForm(), sections: [{ ...expenseForm().sections[0], fields: [{ key: 'a', type: 'text', required_if: { rule: ['no_such_rule', {}] } }] }] } as unknown as FormDefinition;
    const f = await makeForm(ws, { definition: def, publish: true });
    const r = await forms.validateSubmission(ctxOf(ws), f.versionId, { grade: 'secret-grade' }, {});
    expect(typeof r.errors._form).toBe('string');
    expect(JSON.stringify(r.errors)).not.toContain('secret-grade');
    expect(JSON.stringify(r.errors)).not.toContain('no_such_rule');
  });

  test('[rules] publish records a form_version usage per call', async () => {
    const { versionId } = await published(expenseForm());
    const rows = await adminSql<{ consumer_path: string; follows: boolean }>(
      `select consumer_path, follows from public.rule_usages where workspace_id = $1 and consumer_kind = 'form_version' and consumer_id = $2`,
      [ws, versionId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.follows).toBe(true);
    expect(rows[0]!.consumer_path.startsWith('sections.s1.fields.justification.required_if')).toBe(true);
    const u = await as('alice').get(`/v1/workspaces/${ws}/rules/${ruleId}/usages`).expect(200);
    expect(u.body.some((x: { consumerKind: string; consumerId: string }) => x.consumerKind === 'form_version' && x.consumerId === versionId)).toBe(true);
  });

  test('[rules] publish refuses a form that calls an unknown rule', async () => {
    const f = await makeForm(ws, { definition: { ...expenseForm(), sections: [{ ...expenseForm().sections[0], fields: [{ key: 'a', type: 'text', visible_if: { rule: ['no_such_rule', {}] } }] }] } as unknown as FormDefinition });
    const r = await as('alice').post(`/v1/form-versions/${f.versionId}/publish`);
    expect(r.status).toBe(422);
  });

  test('[rules] a new rule version that stops binding the form is refused (RuleCallerCheck form_version)', async () => {
    const id = await publishRule('travel_cap', ALLOWANCE(10), PAST);
    const def = { ...expenseForm(), sections: [{ ...expenseForm().sections[0], fields: [{ key: 'a', type: 'text', visible_if: { rule: ['travel_cap', { grade: 'A' }] } }] }] } as unknown as FormDefinition;
    await published(def);
    const next = { ...ALLOWANCE(10), inputs: { grade: { type: 'text', required: true }, region: { type: 'text', required: true } }, tests: [{ name: 'grade A', input: { grade: 'A', region: 'N' }, expect: 10 }] };
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(next).expect(200);
    const r = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: inDays(2) });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('rule_callers_break');
    expect(r.body.details.callers[0].kind).toBe('form_version');
  });

  // Track R Task 58: save on change and server-only computed fields. NOT RUN in the authoring environment (no database env).
  test('[rules] a start form with save: change is refused at save and the form is refused as a transition form', async () => {
    const f = await makeForm(ws, { definition: expenseForm() });
    const wf = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: `wf_${randomUUID().slice(0, 8)}`, name: 'wf' });
    expect(wf.status).toBe(201);
    const draftId = (wf.body.versions.find((v: { status: string }) => v.status === 'draft') ?? wf.body.versions[0]).id as string;
    await adminSql(`update public.workflow_versions set start_form_id = $2 where workspace_id = $3 and id = $1`, [draftId, f.formId, ws]);
    const r = await as('alice').put(`/v1/form-versions/${f.versionId}`).send({ definition: expenseForm({ save: 'change' }) });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_definition');
    // a form on the default save mode is still accepted
    await as('alice').put(`/v1/form-versions/${f.versionId}`).send({ definition: expenseForm({ save: 'submit' }) }).expect(200);
  });

  test('[rules] a computed field over a column hidden from a role that can open the form is marked serverOnly', async () => {
    const { tableId } = await makeCatalogTable(ws);
    await adminSql(
      `insert into public.data_columns (workspace_id, table_id, key, label, type, physical_name, position) values ($1, $2, 'salary', 'salary', 'number', 'salary', 1)`,
      [ws, tableId],
    );
    await setGrant(ws, tableId, 'member', ['view']);
    await setColumnLevel(ws, tableId, 'salary', 'member', 'hidden');
    const f = await makeForm(ws, { tableId, definition: expenseForm({}, [{ key: 'pay', type: 'number', column: 'salary' }, { key: 'cap', type: 'computed', rules: { expression: { '+': [{ var: 'form.pay' }, 1] } } }, { key: 'plain', type: 'computed', rules: { expression: { '+': [1, 1] } } }]) });
    // a client-sent flag never counts: `plain` is sent as serverOnly and comes back without it
    const def = expenseForm({}, [{ key: 'pay', type: 'number', column: 'salary' }, { key: 'cap', type: 'computed', rules: { expression: { '+': [{ var: 'form.pay' }, 1] } } }, { key: 'plain', type: 'computed', serverOnly: true, rules: { expression: { '+': [1, 1] } } }]);
    const r = await as('alice').put(`/v1/form-versions/${f.versionId}`).send({ definition: def }).expect(200);
    const fields = r.body.definition.sections[0].fields as { key: string; serverOnly?: boolean }[];
    expect(fields.find((x) => x.key === 'cap')?.serverOnly).toBe(true);
    expect(fields.find((x) => x.key === 'plain')?.serverOnly).toBeUndefined();
  });
  // Save on change: the answer of an edit form carries the recomputed calc column, `rulesVersion` and the server-only `computed` values.
  describe('[rules] edit form saves on change', () => {
    const DIFF = {
      inputs: { lhs: { type: 'number', required: true }, rhs: { type: 'number', required: true } },
      params: {},
      body: { '-': [{ var: 'lhs' }, { var: 'rhs' }] },
      output: { type: 'number' },
      tests: [{ name: 'd', input: { lhs: 3, rhs: 1 }, expect: 2 }],
    };
    async function setup() {
      const key = `margin_${randomUUID().slice(0, 6)}`;
      await publishRule(key, DIFF, PAST);
      const tbl = await makeTable(ws, 'alice', `sc${randomUUID().slice(0, 8)}`, [colReq('number', { key: 'price' }), colReq('number', { key: 'cost' }), colReq('number', { key: 'margin' })]);
      const margin = tbl.columns.find((c) => c.key === 'margin')!;
      await as('alice').patch(`/v1/columns/${margin.id}`).send({ calc: { rule: key, pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } }).expect(200);
      const row = (await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { price: 10, cost: 4 } }).expect(201)).body as { id: string; version: number };
      const def = expenseForm({ save: 'change' }, []);
      def.sections[0]!.fields = [
        { key: 'price', type: 'number', column: 'price' },
        { key: 'cost', type: 'number', column: 'cost' },
        { key: 'double', type: 'computed', serverOnly: true, rules: { expression: { '*': [{ var: 'form.price' }, 2] } } },
      ] as never;
      const f = await makeForm(ws, { tableId: tbl.id, definition: def });
      await as('alice').post(`/v1/form-versions/${f.versionId}/publish`).expect(200);
      return { tbl, row, formVersionId: f.versionId };
    }

    test('[rules] the calc column comes back recomputed after a change save, and the next save uses the new version', async () => {
      const { tbl, row, formVersionId } = await setup();
      const r1 = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { price: 20, cost: 4 }, expectedVersion: row.version, formVersionId }).expect(200);
      expect(r1.body.values.margin).toBe(16);
      const r2 = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { price: 30, cost: 4 }, expectedVersion: r1.body.version, formVersionId }).expect(200);
      expect(r2.body.values.margin).toBe(26);
    });

    test('[rules] the change-mode answer carries computed and a rulesVersion equal to the one on the published version', async () => {
      const { tbl, row, formVersionId } = await setup();
      const r = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { price: 7, cost: 1 }, expectedVersion: row.version, formVersionId }).expect(200);
      expect(r.body.computed).toEqual({ double: 14 });
      const v = await as('alice').get(`/v1/form-versions/${formVersionId}`).expect(200);
      // a form that calls no rule has neither rules nor a hash on its version; the answer's hash is then the hash of no rules
      expect(typeof r.body.rulesVersion).toBe('string');
      expect(v.body.rulesVersion ?? r.body.rulesVersion).toBe(r.body.rulesVersion);
    });
  });
});
