import { NOTIFY_ROOT_MAX, notifyRender, readNotifyRender, renderWithout } from './notify-render';

const row = { code: 'A-1', secret: 'CANARY_S' };
const root = { row, run: { state: 'review', context: { row, copy: 'CANARY_S' } }, input: { row: { secret: 'CANARY_S' } }, effects: {}, transforms: {}, calls: {}, actor: {} };
const hide = new Set(['secret']);

describe('[security] [access] [engine] a notify text rendered again for a recipient who cannot read some column', () => {
  const render = notifyRender('Row {{row.code}}', 'secret={{row.secret}} ctx={{run.context.row.secret}} pl={{payload.row.secret}}', {}, root);

  test('the row cells are gone by every route a template reads them, the others stay', () => {
    const t = renderWithout(render, hide);
    expect(t.title).toBe('Row A-1');
    expect(JSON.stringify(t)).not.toContain('CANARY_S');
  });

  test('{{payload.k}} from a payloadMapping that copies a hidden cell copies nothing (derived again, not patched)', () => {
    const r = notifyRender('t', 'a={{payload.k}} b={{payload.s}} c={{payload.code}}', { k: '$.row.secret', s: 'x-{{row.secret}}-y', code: '$.row.code' }, root);
    expect(renderWithout(r, new Set()).body).toContain('CANARY_S');
    const t = renderWithout(r, hide);
    expect(JSON.stringify(t)).not.toContain('CANARY_S');
    expect(t.body).toContain('c=A-1');
  });

  test('{{input.row.secret}} is blanked whole', () => {
    const r = notifyRender('t', '{{input.row.secret}}|{{input.row.other}}', {}, root);
    expect(JSON.stringify(renderWithout(r, hide))).not.toContain('CANARY_S');
  });

  test('{{run.context.copy}} (a copy under another key) is blanked, the run state stays', () => {
    const r = notifyRender('{{run.state}}', '{{run.context.copy}}', {}, root);
    const t = renderWithout(r, hide);
    expect(JSON.stringify(t)).not.toContain('CANARY_S');
    expect(t.title).toBe('review');
  });

  test('run.correlationKey (computed from a row cell) is blanked, however it is read', () => {
    const withKey = { ...root, run: { ...root.run, correlationKey: 'CANARY_S' } };
    const r = notifyRender('{{run.correlationKey}}', 'a={{run.correlationKey}} b={{payload.k}}', { k: '$.run.correlationKey' }, withKey);
    expect(JSON.stringify(renderWithout(r, hide))).not.toContain('CANARY_S');
  });

  test('nothing hidden: nothing removed', () => {
    expect(renderWithout(render, new Set()).body).toContain('CANARY_S');
  });

  test('fail closed: a snapshot too large to keep gives the generic text (as for no snapshot), not a half-rendered one', () => {
    const big = notifyRender('Row {{row.code}}', '{{row.secret}}', {}, { row: { code: 'A-1', secret: 'x'.repeat(NOTIFY_ROOT_MAX + 1) } });
    expect(big.root).toBeNull();
    expect(renderWithout(big, hide)).toEqual({ title: 'A workflow notification', body: null });
  });

  test('fail closed: a job queued before this change has no render at all, so the text is generic', () => {
    expect(readNotifyRender(undefined)).toBeNull();
    expect(renderWithout(null, hide)).toEqual({ title: 'A workflow notification', body: null });
  });

  test('the snapshot round-trips through the job payload', () => {
    expect(readNotifyRender(JSON.parse(JSON.stringify(render)))).toEqual(render);
  });
});
