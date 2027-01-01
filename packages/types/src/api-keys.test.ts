import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { API_KEY_SCOPES, CreateApiKeyRequestSchema } from './index.ts';

const create = (scopes: string[]) => CreateApiKeyRequestSchema.safeParse({ name: 'k', scopes });

describe('[types] api key scopes', () => {
  test('api key scopes: config scopes combine; migration:write alone', () => {
    for (const s of ['config:read', 'config:plan', 'config:apply']) assert.ok((API_KEY_SCOPES as readonly string[]).includes(s), s);
    assert.equal(create(['config:read', 'config:plan', 'config:apply']).success, true, 'the three config scopes combine');
    assert.equal(create(['config:apply']).success, true, 'one config scope alone');
    assert.equal(create(['config:read', 'rows:read']).success, true, 'a config scope combines with an ordinary scope');
    assert.equal(create(['migration:write']).success, true, 'migration:write alone');
    assert.equal(create(['migration:write', 'config:read']).success, false, 'migration:write refuses a config scope');
    assert.equal(create(['migration:write', 'rows:read']).success, false, 'migration:write refuses any other scope');
    assert.equal(create(['config:read', 'config:read']).success, false, 'duplicates refused');
  });


  test('api key scopes: actor:on_behalf_of combines with ordinary scopes, never with migration:write', () => {
    assert.ok((API_KEY_SCOPES as readonly string[]).includes('actor:on_behalf_of'));
    assert.equal(create(['leads:write', 'actor:on_behalf_of']).success, true);
    assert.equal(create(['migration:write', 'actor:on_behalf_of']).success, false);
  });
});
