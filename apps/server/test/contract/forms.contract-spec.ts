import { ErrorEnvelopeSchema, FormCheckReportSchema, FormDTOSchema, FormSummaryDTOSchema, FormVersionDTOSchema } from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeForm, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[forms] library contracts', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST, GET, draft, archive, PUT and GET of versions match FormDTO / FormVersionDTO / FormSummaryDTO', async () => {
    const created = await as('alice').post(`/v1/workspaces/${ws}/forms`).send({ key: 'contract_form', name: 'Contract', description: 'd' });
    expect(created.status).toBe(201);
    const form = FormDTOSchema.parse(created.body);

    const list = await as('bob').get(`/v1/workspaces/${ws}/forms`);
    expect(list.status).toBe(200);
    expect(z.array(FormSummaryDTOSchema).parse(list.body).map((f) => f.id)).toContain(form.id);

    expect(FormDTOSchema.parse((await as('bob').get(`/v1/forms/${form.id}`)).body).id).toBe(form.id);

    const draft = await as('alice').post(`/v1/forms/${form.id}/draft`);
    expect(draft.status).toBe(200);
    const v = FormVersionDTOSchema.parse(draft.body);
    expect(v.id).toBe(form.draftVersionId);

    const read = await as('bob').get(`/v1/form-versions/${v.id}`);
    expect(read.status).toBe(200);
    FormVersionDTOSchema.parse(read.body);

    const saved = await as('alice').put(`/v1/form-versions/${v.id}`).send({ definition: v.definition });
    expect(saved.status).toBe(200);
    FormVersionDTOSchema.parse(saved.body);

    const check = await as('alice').post(`/v1/form-versions/${v.id}/check`);
    expect(check.status).toBe(200);
    FormCheckReportSchema.parse(check.body);
    const published = await as('alice').post(`/v1/form-versions/${v.id}/publish`);
    expect(published.status).toBe(422); // an empty form has no section
    expect(() => ErrorEnvelopeSchema.parse(published.body)).not.toThrow();

    const archived = await as('alice').post(`/v1/forms/${form.id}/archive`);
    expect(archived.status).toBe(200);
    expect(FormDTOSchema.parse(archived.body).archivedAt).not.toBeNull();
  });

  test('form errors match ErrorEnvelope', async () => {
    const { versionId } = await makeForm(ws, { publish: true });
    for (const r of [
      await as('alice').post(`/v1/workspaces/${ws}/forms`).send({ key: 'Bad Key', name: 'x' }),
      await as('bob').post(`/v1/workspaces/${ws}/forms`).send({ key: 'bobs', name: 'x' }),
      await as('alice').put(`/v1/form-versions/${versionId}`).send({ definition: { schema_version: 3, sections: [] } }),
      await as('alice').get('/v1/forms/00000000-0000-0000-0000-000000000000'),
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
  });
});
