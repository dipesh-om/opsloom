import type { FormField, RelatedView, TableMeta } from '@wb/types';
import { checkPanelSource, panelProblems, pickVisible } from './form-server-checks';

const table = {
  columnsByKey: new Map<string, unknown>([
    ['asset', { key: 'asset', type: 'link', deletedAt: null }],
    ['gone', { key: 'gone', type: 'link', deletedAt: new Date() }],
    ['name', { key: 'name', type: 'text', deletedAt: null }],
  ]),
} as unknown as TableMeta;
const views = [
  { key: 'history', placements: ['card', 'step_form'] },
  { key: 'tabs', placements: ['tab'] },
] as unknown as RelatedView[];
const actions = [{ id: 'lookup' }];
const panel = (source: unknown): Pick<FormField, 'type' | 'rules'> => ({ type: 'panel', rules: { source } as FormField['rules'] });

describe('[forms] checkPanelSource', () => {
  it('accepts a live link column, a step_form view and a known action', () => {
    expect(checkPanelSource(panel({ kind: 'link', column: 'asset' }), table, views, actions)).toBeNull();
    expect(checkPanelSource(panel({ kind: 'view', view: 'history' }), table, views, actions)).toBeNull();
    expect(checkPanelSource(panel({ kind: 'action', action: 'lookup', show: { Status: 'status' } }), table, views, actions)).toBeNull();
  });
  it('refuses a missing link column, a view without step_form, an unknown action id', () => {
    expect(checkPanelSource(panel({ kind: 'link', column: 'nope' }), table, views, actions)).toMatch(/not a link column/);
    expect(checkPanelSource(panel({ kind: 'link', column: 'name' }), table, views, actions)).toMatch(/not a link column/);
    expect(checkPanelSource(panel({ kind: 'link', column: 'gone' }), table, views, actions)).toMatch(/not a link column/);
    expect(checkPanelSource(panel({ kind: 'view', view: 'tabs' }), table, views, actions)).toMatch(/not placed on step_form/);
    expect(checkPanelSource(panel({ kind: 'view', view: 'nope' }), table, views, actions)).toMatch(/no related view/);
    expect(checkPanelSource(panel({ kind: 'action', action: 'nope', show: {} }), table, views, actions)).toMatch(/no action/);
  });
  it('refuses a panel with no usable source and a link source on a form with no table', () => {
    expect(checkPanelSource({ type: 'panel', rules: {} }, table, views, actions)).toMatch(/valid source/);
    expect(checkPanelSource(panel({ kind: 'link', column: 'asset' }), null, views, actions)).toMatch(/bound to a table/);
  });
  it('ignores other field types', () => {
    expect(checkPanelSource({ type: 'text' }, table, views, actions)).toBeNull();
  });
});

describe('[forms] panel is value-less in the server scope', () => {
  it('pickVisible drops a submitted panel and display key but keeps real fields', () => {
    const fields = [{ key: 'note', type: 'text' }, { key: 'history', type: 'panel' }, { key: 'info', type: 'display' }] as unknown as FormField[];
    const skip = { key: 'x', type: 'text' } as FormField;
    expect(pickVisible(fields, { note: 'a', history: 'tampered', info: 'x' }, {}, skip)).toEqual({ note: 'a' });
  });
});

describe('[forms] panelProblems', () => {
  it('reports the path of each bad panel', () => {
    const meta = { ...table, table: { settings: { relatedViews: views } } } as unknown as TableMeta;
    const definition = {
      sections: [{ id: 's', fields: [{ key: 'a', type: 'text' }, { key: 'p', type: 'panel', rules: { source: { kind: 'view', view: 'tabs' } } }] }],
      actions,
    };
    expect(panelProblems(definition, meta)).toEqual([{ path: 'sections.0.fields.1.rules.source', message: expect.stringMatching(/step_form/) }]);
    expect(panelProblems({ sections: 'x' }, meta)).toEqual([]);
  });
});
