import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SAMPLE_OPS } from './ids.mjs';
import { OUTSIDERS, USERS, assertLoopbackDatabase, identitySql } from './identity.mjs';

describe('[platform] Sample Ops identity', () => {
  const sql = identitySql();

  test('one user per role on example.test plus owner and approver', () => {
    assert.deepEqual(USERS.map((u) => u.role), ['owner', 'approver', 'dispatcher', 'technician', 'supervisor', 'finance', 'viewer', 'region_viewer', 'region_editor']);
    for (const u of USERS) assert.equal(u.email, `${u.role}@sample-ops.example.test`);
    assert.equal(new Set(USERS.map((u) => u.id)).size, USERS.length);
    assert.equal(USERS.filter((u) => u.role === 'owner').length, 1);
    assert.ok(sql.includes(SAMPLE_OPS.id));
    for (const u of USERS) assert.ok(sql.includes(u.email));
  });

  test('the approver is a workspace admin and the package roles are held as role keys', () => {
    assert.match(sql, /workspace_members[\s\S]*'admin', '\{\}'/);
    for (const r of ['dispatcher', 'technician', 'supervisor', 'finance', 'viewer', 'region_viewer', 'region_editor']) assert.match(sql, new RegExp(`'member', '\\{${r}\\}'`));
  });

  test('the two region roles sit in different regions from the technician and from each other', () => {
    const region = (role) => USERS.find((u) => u.role === role)?.region;
    assert.deepEqual(['technician', 'region_viewer', 'region_editor'].map(region), ['north', 'south', 'east']);
  });

  test('an outsider has a login but no seat in the workspace', () => {
    assert.deepEqual(OUTSIDERS.map((u) => u.key), ['zed']);
    const zed = OUTSIDERS[0];
    assert.equal(zed.email, 'zed@sample-ops.example.test');
    assert.ok(sql.includes(zed.email), 'the user row is inserted');
    assert.ok(!USERS.some((u) => u.email === zed.email || u.id === zed.id), 'not one of the members');
    const members = sql.slice(sql.indexOf('insert into public.workspace_members'));
    assert.ok(!members.includes(zed.id), 'no workspace_members row');
    assert.equal(new Set([...USERS, ...OUTSIDERS].map((u) => u.id)).size, USERS.length + OUTSIDERS.length, 'ids are distinct');
  });

  test('identity SQL is idempotent', () => {
    const inserts = sql.match(/insert into/g).length;
    assert.equal(sql.match(/on conflict/g).length, inserts);
    assert.match(sql, /create schema if not exists data_sample_ops authorization wb_ddl/);
    assert.equal(sql.split("'").length % 2, 1);
  });

  test('refuses a non-loopback database', () => {
    assert.doesNotThrow(() => assertLoopbackDatabase('postgres://u:p@127.0.0.1:5432/db'));
    assert.doesNotThrow(() => assertLoopbackDatabase('postgres://u:p@localhost:5432/db'));
    assert.throws(() => assertLoopbackDatabase('postgres://u:p@db.internal.example:5432/db'), /not local/);
    assert.throws(() => assertLoopbackDatabase('not a url'), /not local/);
  });
});
