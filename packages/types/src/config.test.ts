import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CheckFindingSchema,
  ConfigExportDTOSchema,
  ConfigFourEyesEnum,
  ConfigPolicyDTOSchema,
  ConfigPolicyRequestSchema,
  ApplyResultDTOSchema,
  DeploymentDTOSchema,
  DriftItemSchema,
  PlanDTOSchema,
  PlanRequestSchema,
  PlanStatusEnum,
  VerifyRequestSchema,
  ResolvedEnvDTOSchema,
  SecretNameDTOSchema,
  StatusDTOSchema,
  VerdictEnum,
  VerifyAcceptedDTOSchema,
  VerifyDTOSchema,
  WatchDTOSchema,
} from './index.ts';

const env = { name: 'qa', values: { HOST: 'https://qa.example.com' }, schedules: { run: ['nightly'] }, allowedHosts: null, mocks: null };
const deployment = {
  id: '01900000-0000-7000-8000-000000000001',
  planId: null,
  commit: 'abc123',
  environment: 'qa',
  actorKind: 'api_key',
  startedAt: '2026-10-16T00:00:00.000Z',
  finishedAt: null,
  result: 'applied',
  verify: null,
  watch: null,
};

describe('[types] workspace config as code', () => {
  test('ConfigExportDTO is files, formatVersion 1 and the omitted list only', () => {
    assert.equal(ConfigExportDTOSchema.safeParse({ files: { 'wb.yaml': 'formatVersion: 1\n' }, formatVersion: 1, omitted: [{ kind: 'form', key: 'intake', reason: 'unpublished' }] }).success, true);
    assert.equal(ConfigExportDTOSchema.safeParse({ files: {}, formatVersion: 1 }).success, false);
    assert.equal(ConfigExportDTOSchema.safeParse({ files: {}, formatVersion: 2, omitted: [] }).success, false);
    assert.equal(ConfigExportDTOSchema.safeParse({ files: { a: 1 }, formatVersion: 1, omitted: [] }).success, false);
    assert.equal(ConfigExportDTOSchema.safeParse({ files: {}, formatVersion: 1, omitted: [{ kind: 'form', key: 'x', reason: 'because' }] }).success, false);
  });
  test('ResolvedEnvDTO carries string values only and rejects unknown keys (no secrets travel)', () => {
    assert.equal(ResolvedEnvDTOSchema.safeParse(env).success, true);
    assert.equal(ResolvedEnvDTOSchema.safeParse({ ...env, values: { N: 3 } }).success, false);
    assert.equal(ResolvedEnvDTOSchema.safeParse({ ...env, secrets: { K: 'v' } }).success, false);
    assert.equal(ResolvedEnvDTOSchema.safeParse({ ...env, allowedHosts: ['api.example.com'], mocks: { 'a.b': { ok: true } } }).success, true);
  });
  test('PlanRequest needs files, environment and minPlatformVersion; replay is a bounded integer', () => {
    const base = { files: { 'wb.yaml': 'x' }, environment: env, minPlatformVersion: '1.0.0' };
    assert.equal(PlanRequestSchema.safeParse(base).success, true);
    assert.equal(PlanRequestSchema.safeParse({ ...base, replay: 200 }).success, true);
    assert.equal(PlanRequestSchema.safeParse({ ...base, replay: -1 }).success, false);
    assert.equal(PlanRequestSchema.safeParse({ files: {}, environment: env }).success, false);
  });
  test('PlanStatus and Verdict vocabularies', () => {
    assert.deepEqual(PlanStatusEnum.options, ['running', 'ready', 'failed', 'expired', 'applied']);
    assert.deepEqual(VerdictEnum.options, ['blocks', 'warns', 'safe']);
  });
  test('CheckFinding and PlanDTO round trip; recordKeys stay keys', () => {
    const f = { check: 'data-safety', verdict: 'blocks', objectId: 'column:vehicles.puc', code: 'column_has_data', message: 'has data', count: 3, recordKeys: ['car_drop #1'] };
    assert.equal(CheckFindingSchema.safeParse(f).success, true);
    assert.equal(CheckFindingSchema.safeParse({ ...f, verdict: 'nope' }).success, false);
    const plan = { id: '01900000-0000-7000-8000-000000000002', status: 'ready', changes: [], findings: [f], blocked: true, reportMarkdown: '# plan', targetHash: 'h', expiresAt: '2026-10-17T00:00:00.000Z' };
    assert.equal(PlanDTOSchema.safeParse(plan).success, true);
    assert.equal(PlanDTOSchema.safeParse({ ...plan, status: 'weird' }).success, false);
  });
  test('ApplyResult is a deployment with warnings (code and key) and webhooks (never a secret field)', () => {
    const w = { code: 'workflow_binding_autostart', key: 'car_handover' };
    const h = { kind: 'invoker', key: 'car_handover.crm_webhook', url: 'https://example.test/v1/invokers/x/webhook', status: 'new', secretSet: false };
    assert.equal(ApplyResultDTOSchema.safeParse({ ...deployment, warnings: [w], webhooks: [h] }).success, true);
    assert.equal(ApplyResultDTOSchema.safeParse({ ...deployment, warnings: [{ ...w, message: 'free text' }], webhooks: [] }).success, false);
    assert.equal(ApplyResultDTOSchema.safeParse({ ...deployment, warnings: [], webhooks: [{ ...h, secret: 's' }] }).success, false);
    assert.equal(ApplyResultDTOSchema.safeParse({ ...deployment, warnings: [{ code: 'Not A Code', key: 'k' }], webhooks: [] }).success, false);
  });
  test('Verify request: a uuid deployment, access expectations with known actions and levels; anything else is refused', () => {
    assert.equal(VerifyRequestSchema.safeParse({}).success, true);
    const t = { key: 'driver_cannot_read_amount', role: 'driver', table: 'payments', actions: { view: true, edit: false }, columns: { amount: 'hidden' } };
    assert.equal(VerifyRequestSchema.safeParse({ deploymentId: deployment.id, accessTests: [t] }).success, true);
    assert.equal(VerifyRequestSchema.safeParse({ deploymentId: 'latest' }).success, false);
    assert.equal(VerifyRequestSchema.safeParse({ accessTests: [{ ...t, columns: { amount: 'secret' } }] }).success, false);
    assert.equal(VerifyRequestSchema.safeParse({ accessTests: [{ ...t, extra: 1 }] }).success, false);
    assert.equal(VerifyDTOSchema.safeParse({ deploymentId: deployment.id, rows: [], finishedAt: '2026-10-20T00:00:00.000Z' }).success, true);
    // key-shaped strings only: no control or bidi characters, no spaces
    for (const bad of [{ key: 'a\u202eb' }, { role: 'dri\nver' }, { table: 'pay ments' }, { table: 'Payments' }, { columns: { 'am\u2066ount': 'hidden' } }]) {
      assert.equal(VerifyRequestSchema.safeParse({ accessTests: [{ ...t, ...bad }] }).success, false, JSON.stringify(bad));
    }
  });
  test('a verify run token is optional on the accepted answer and on the stored result', () => {
    assert.equal(VerifyAcceptedDTOSchema.safeParse({ deploymentId: deployment.id }).success, true);
    assert.equal(VerifyAcceptedDTOSchema.safeParse({ deploymentId: deployment.id, runId: 'r1' }).success, true);
    assert.equal(VerifyDTOSchema.safeParse({ deploymentId: deployment.id, rows: [], runId: 'r1' }).success, true);
  });
  test('Deployment, Verify, Watch, Drift and Status shapes', () => {
    assert.equal(DeploymentDTOSchema.safeParse(deployment).success, true);
    assert.equal(DeploymentDTOSchema.safeParse({ ...deployment, actorKind: 'robot' }).success, false);
    assert.equal(VerifyDTOSchema.safeParse({ deploymentId: deployment.id, rows: [{ objectId: 'a', check: 'c', status: 'working', detail: '' }] }).success, true);
    assert.equal(VerifyDTOSchema.safeParse({ deploymentId: deployment.id, rows: [{ objectId: 'a', check: 'c', status: 'maybe', detail: '' }] }).success, false);
    assert.equal(WatchDTOSchema.safeParse({ deploymentId: deployment.id, forMinutes: 30, rows: [{ objectId: 'a', before: 1, after: 2, changedByDeploy: true, via: 'b' }] }).success, true);
    const drift = { objectId: 'table:vehicles', appliedHash: 'a', currentHash: 'b' };
    assert.equal(DriftItemSchema.safeParse(drift).success, true);
    assert.equal(StatusDTOSchema.safeParse({ mode: 'locked', unlockedUntil: null, lastDeployment: deployment, drift: [drift] }).success, true);
    assert.equal(StatusDTOSchema.safeParse({ mode: 'sealed', unlockedUntil: null, lastDeployment: null, drift: [] }).success, false);
  });
  test('SecretNameDTO exposes name, set, updatedBy, updatedAt and never a value', () => {
    const s = { name: 'LSQ_KEY', set: true, updatedBy: null, updatedAt: null };
    assert.equal(SecretNameDTOSchema.safeParse(s).success, true);
    assert.equal(SecretNameDTOSchema.safeParse({ ...s, value: 'x' }).success, false);
  });
});

describe('[types] config policy schemas', () => {
  test('the policy answer is strict and has only the strict four-eyes value (no exemption value)', () => {
    assert.equal(ConfigPolicyDTOSchema.safeParse({ fourEyes: 'strict' }).success, true);
    assert.equal(ConfigPolicyDTOSchema.safeParse({ fourEyes: 'exempt' }).success, false);
    assert.equal(ConfigPolicyDTOSchema.safeParse({ fourEyes: 'strict', openMode: false }).success, false);
    assert.equal(ConfigFourEyesEnum.options.length, 1);
  });
  test('the request needs at least one known field and refuses anything else', () => {
    assert.equal(ConfigPolicyRequestSchema.safeParse({ openMode: true }).success, false);
    assert.equal(ConfigPolicyRequestSchema.safeParse({ fourEyes: 'strict' }).success, true);
    assert.equal(ConfigPolicyRequestSchema.safeParse({}).success, false);
    assert.equal(ConfigPolicyRequestSchema.safeParse({ fourEyes: 'strict', mocks: {} }).success, false);
    assert.equal(ConfigPolicyRequestSchema.safeParse({ fourEyes: 'exempt' }).success, false);
  });
});
