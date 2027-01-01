import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AlterTableRequestSchema, configColumnProblem } from './index.ts';

describe('[types] config data rules (CE-L2 17)', () => {
  test('a mask makes a column personal; strict also counts restricted columns and personal types; files are their own problem', () => {
    assert.equal(configColumnProblem({ type: 'text', masked: true }, false), 'config_personal_column');
    assert.equal(configColumnProblem({ type: 'text', masked: false }, true), null);
    assert.equal(configColumnProblem({ type: 'text', masked: false, restricted: true }, true), 'config_personal_column');
    assert.equal(configColumnProblem({ type: 'text', masked: false, restricted: true }, false), null);
    for (const type of ['member', 'created_by', 'updated_by', 'email', 'phone', 'location', 'sensitive']) {
      assert.equal(configColumnProblem({ type, masked: false }, true), 'config_personal_column');
      assert.equal(configColumnProblem({ type, masked: false }, false), null);
    }
    assert.equal(configColumnProblem({ type: 'file', masked: false }, true), 'config_file_column');
    assert.equal(configColumnProblem({ type: 'photo_checklist', masked: false }, false), 'config_file_column');
  });

  test('the alter request takes a data role and a row key column (or null), nothing else', () => {
    assert.ok(AlterTableRequestSchema.safeParse({ dataRole: 'config', rowKeyColumn: 'c1' }).success);
    assert.ok(AlterTableRequestSchema.safeParse({ dataRole: 'operational', rowKeyColumn: null }).success);
    assert.ok(!AlterTableRequestSchema.safeParse({ dataRole: 'shared' }).success);
  });
});
