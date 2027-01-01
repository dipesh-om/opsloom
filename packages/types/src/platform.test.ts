import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PERMISSION_KEYS,
  PLATFORM_PERMISSION_KEYS,
  PLATFORM_PERMISSION_MIN_ROLE,
  PLATFORM_ROLES,
  PLATFORM_ROLE_PERMISSIONS,
  CreateAccessGrantRequestSchema,
  MeDTOSchema,
  PlatformJobDTOSchema,
  RetryJobsRequestSchema,
  WB_BG_COOKIE,
  platformPermissionsFor,
} from './index.ts';

const WS = '0192f3a0-0000-7000-8000-000000000001';
const U = '0192f3a0-0000-7000-8000-000000000002';
const sampleJob = {
  id: 'j1', workspaceId: WS, workspaceSlug: 'acme', kind: 'platform.purge_workspace', queue: 'wb_platform',
  status: 'pending', deadReason: null, phase: 'pending', attempts: 0, maxAttempts: 5,
  runAfter: '2026-10-03T00:00:00.000Z', errorCode: null, errorExcerpt: null,
  createdAt: '2026-10-03T00:00:00.000Z', updatedAt: '2026-10-03T00:00:00.000Z',
};

describe('[platform-admin] platform roles and permissions', () => {
  test('roles are ordered and every role includes view_platform', () => {
    for (const r of PLATFORM_ROLES) assert.ok(PLATFORM_ROLE_PERMISSIONS[r].includes('view_platform'));
    assert.deepEqual(platformPermissionsFor('platform_owner'), [...PLATFORM_PERMISSION_KEYS]);
    assert.deepEqual(platformPermissionsFor(null), []);
  });
  test('owner-only keys', () => {
    assert.equal(PLATFORM_PERMISSION_MIN_ROLE.delete_workspaces, 'platform_owner');
    assert.equal(PLATFORM_PERMISSION_MIN_ROLE.manage_platform_members, 'platform_owner');
    assert.equal(PLATFORM_PERMISSION_MIN_ROLE.manage_platform_jobs, 'platform_admin');
  });
  test('platform keys and workspace keys are disjoint', () => {
    assert.equal(PLATFORM_PERMISSION_KEYS.filter((k) => (PERMISSION_KEYS as readonly string[]).includes(k)).length, 0);
  });
  test('PlatformJobDTO has no payload, result or idempotencyKey', () => {
    const keys = Object.keys(PlatformJobDTOSchema.shape);
    for (const k of ['payload', 'result', 'idempotencyKey']) assert.ok(!keys.includes(k));
    assert.ok(PlatformJobDTOSchema.strict().parse(sampleJob));
    assert.throws(() => PlatformJobDTOSchema.strict().parse({ ...sampleJob, payload: {} }));
  });
  test('request bounds', () => {
    assert.throws(() => CreateAccessGrantRequestSchema.parse({ reason: 'short' }));
    assert.throws(() => CreateAccessGrantRequestSchema.parse({ reason: 'investigating ticket 42', durationMinutes: 241 }));
    assert.equal(CreateAccessGrantRequestSchema.parse({ reason: 'investigating ticket 42' }).durationMinutes, 60);
    assert.throws(() => RetryJobsRequestSchema.parse({ ids: [], reason: 'retry after fix' }));
  });
  test('MeDTO without breakGlass still parses (W0 responses)', () =>
    assert.ok(MeDTOSchema.parse({ workspaceId: WS, userId: U, role: 'member', roles: [], permissions: [], attributes: {} })));
  test('WB_BG_COOKIE', () => assert.equal(WB_BG_COOKIE('abc'), 'wb_bg_abc'));
});
