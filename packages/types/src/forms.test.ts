import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FieldTypeEnum } from './forms.ts';
import { PanelRulesSchema, PanelSourceSchema, PhotoCompareSchema } from './form-panel.ts';

describe('[types] photo_checklist and panel field types', () => {
  it('the field type enum has both', () => {
    assert.equal(FieldTypeEnum.safeParse('photo_checklist').success, true);
    assert.equal(FieldTypeEnum.safeParse('panel').success, true);
  });
  it('a panel source is one of link, view or action', () => {
    assert.equal(PanelSourceSchema.safeParse({ kind: 'link', column: 'asset' }).success, true);
    assert.equal(PanelSourceSchema.safeParse({ kind: 'view', view: 'history' }).success, true);
    assert.equal(PanelSourceSchema.safeParse({ kind: 'action', action: 'lookup', show: { Status: 'result.status' } }).success, true);
    assert.equal(PanelSourceSchema.safeParse({ kind: 'sql', query: 'x' }).success, false);
    assert.equal(PanelSourceSchema.safeParse({ kind: 'link' }).success, false);
  });
  it('panel rules need a source and refuse unknown keys', () => {
    assert.equal(PanelRulesSchema.safeParse({ source: { kind: 'link', column: 'asset' }, columns: ['name'], refresh: true }).success, true);
    assert.equal(PanelRulesSchema.safeParse({ columns: ['name'] }).success, false);
    assert.equal(PanelRulesSchema.safeParse({ source: { kind: 'link', column: 'asset' }, extra: 1 }).success, false);
  });
  it('photo compare needs at least one step', () => {
    assert.equal(PhotoCompareSchema.safeParse({ from: 'step', statusColumn: 'stage', steps: ['intake'] }).success, true);
    assert.equal(PhotoCompareSchema.safeParse({ from: 'step', statusColumn: 'stage', steps: [] }).success, false);
  });
});
