import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { UpdateWorkspaceRequestSchema, WorkspaceSettingsSchema } from './workspace.ts';

describe('[security] workspace settings: clearing the branding', () => {
  test('the update request accepts branding null (the service stores {}); the stored settings and the response do not', () => {
    const req = UpdateWorkspaceRequestSchema.safeParse({ settings: { branding: null } });
    assert.equal(req.success, true);
    assert.equal(req.data?.settings?.branding, null);
    assert.equal(UpdateWorkspaceRequestSchema.safeParse({ settings: { branding: {} } }).success, true);
    assert.equal(WorkspaceSettingsSchema.safeParse({ branding: null }).success, false, 'a stored null would break the config export');
  });

  test('an absent branding stays absent, and a bad branding is still refused', () => {
    assert.equal('branding' in (UpdateWorkspaceRequestSchema.parse({ settings: {} }).settings ?? {}), false);
    assert.equal(UpdateWorkspaceRequestSchema.safeParse({ settings: { branding: { primaryColor: '#ffee00' } } }).success, false);
    assert.equal(UpdateWorkspaceRequestSchema.safeParse({ settings: { branding: 'x' } }).success, false);
  });
});
