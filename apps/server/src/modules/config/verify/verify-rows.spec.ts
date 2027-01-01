// Pure parts of `wb verify`: how a check's outcome becomes a row. Fictional data only.
import { findLeaks } from '../plan/leak-guard';
import { accessRows, affected, capRows, carriedRows, connectorCallRow, MAX_ROWS, postCommitRows, previewRow, reportRow, row, safeRow, sampleRow, skip, unhandledRows } from './verify-rows';

describe('[platform] wb verify rows', () => {
  test('a broken report is failing and tied to report:<key>; a report still building is not judged', () => {
    expect(reportRow('handovers', 'broken')).toEqual({ objectId: 'report:handovers', check: 'report_build', status: 'failing', detail: 'report status broken' });
    expect(reportRow('handovers', 'ready').status).toBe('working');
    expect(reportRow('handovers', 'building').status).toBe('skipped');
    expect(reportRow('handovers', 'stale_definition').status).toBe('skipped');
  });

  test('samples: one failing sample fails the workflow, none is skipped, all pass works; counts only', () => {
    expect(sampleRow('car_handover', [{ outcome: 'pass' }, { outcome: 'fail' }]).status).toBe('failing');
    expect(sampleRow('car_handover', [])).toMatchObject({ status: 'skipped', detail: 'no saved samples' });
    expect(sampleRow('car_handover', [{ outcome: 'pass' }, { outcome: 'restricted' }])).toMatchObject({ status: 'working', detail: '1 pass, 0 fail, 0 stale, 1 restricted, 0 skipped of 2' });
    expect(sampleRow('car_handover', [{ outcome: 'restricted' }]).status).toBe('skipped');
  });

  test('a connector call row has the status and class only, never the error text', () => {
    const r = connectorCallRow('crm', 'search', { ok: false, status: 502, responseClass: 'retryable' });
    expect(r).toEqual({ objectId: 'connector:crm', check: 'connector_test:search', status: 'failing', detail: 'read-only call failed (HTTP 502), retryable' });
    expect(connectorCallRow('crm', 'search', { ok: true, status: 200 }).status).toBe('working');
  });

  test('access expectations: actions and column levels compare with the effective access; an unknown column fails', () => {
    const access = { actions: ['view' as const], columns: { amount: 'hidden' as const, note: 'read' as const } };
    const test = { key: 'driver_cannot_read_amount', actions: { view: true, edit: false }, columns: { amount: 'hidden' as const } };
    expect(accessRows(test, access).map((r) => r.status)).toEqual(['working', 'working', 'working']);
    const granted = { actions: ['view' as const], columns: { amount: 'read' as const } };
    expect(accessRows(test, granted).filter((r) => r.status === 'failing').map((r) => r.check)).toEqual(['access:column:amount']);
    expect(accessRows({ key: 'k', columns: { nope: 'hidden' } }, access)[0]).toMatchObject({ status: 'failing', detail: 'column nope is not in the table' });
    expect(accessRows({ key: 'k' }, access)[0]!.status).toBe('skipped');
  });

  test('inflow preview: row counts and failing column keys, no cell value', () => {
    const rows: { source: unknown; values: Record<string, string>; errors: Record<string, string>; skipped: boolean }[] = [
      { source: { email: 'someone@example.test' }, values: { phone: '+91 90000 00000' }, errors: {}, skipped: false },
      { source: {}, values: {}, errors: { amount: 'not a number: 12x' }, skipped: false },
    ];
    const r = previewRow('crm_leads', { rows });
    expect(r).toEqual({ objectId: 'inflow:crm_leads', check: 'inflow_preview', status: 'failing', detail: '2 rows previewed, 1 with errors; columns: amount' });
    expect(findLeaks(JSON.stringify(r), ['someone@example.test', '+91 90000 00000', '12x'])).toEqual([]);
    expect(previewRow('crm_leads', { rows: [rows[0]!] }).status).toBe('working');
  });

  test('post-commit failures recorded by the apply stay failing, and are not doubled when verify runs again', () => {
    const recorded = { deploymentId: 'd', rows: [row('deployment', 'post_commit', 'failing', 'queue_down')] };
    const once = postCommitRows(recorded);
    expect(once).toEqual([row('deployment', 'post_commit', 'failing', 'post-commit work failed: queue_down')]);
    expect(postCommitRows({ deploymentId: 'd', rows: once })).toEqual(once);
    expect(postCommitRows(null)[0]!.status).toBe('working');
  });

  test('a failed apply stays failing through a verify, and a failed verify keeps the carried rows', () => {
    const failed = { deploymentId: 'd', rows: [row('deployment', 'apply', 'failing', 'apply_failed'), row('report:r1', 'report_build', 'working', 'x')] };
    expect(postCommitRows(failed).map((r) => [r.check, r.status])).toEqual([['post_commit', 'working'], ['apply', 'failing']]);
    expect(postCommitRows({ deploymentId: 'd', rows: postCommitRows(failed) })).toEqual(postCommitRows(failed));
    expect(carriedRows(null)).toEqual([]);
    expect(carriedRows({ deploymentId: 'd', rows: [row('deployment', 'post_commit', 'failing', 'q'), row('deployment', 'apply', 'failing', 'a'), row('x:y', 'samples', 'failing', 'z')] }).map((r) => r.check)).toEqual(['post_commit', 'apply']);
  });

  test('control and bidi characters are removed from every stored text', () => {
    const r = safeRow(row('workflow:a\u202eb', 'samples\u2066', 'failing', 'bad\u001b[31m\u202Etext\u2069\n'));
    expect(Object.values(r).join('|')).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
  });

  test('callers of a changed function are checked with the changed objects', () => {
    const uses: Record<string, string[]> = { 'function:odo_check': ['workflow:hand_over', 'form:intake', 'rule:late_fee'] };
    expect(affected(['function:odo_check', 'report:r1'], (id) => uses[id] ?? [])).toEqual(['form:intake', 'function:odo_check', 'report:r1', 'rule:late_fee', 'workflow:hand_over']);
    expect(affected(['report:r1'], () => ['x:y'])).toEqual(['report:r1']);
  });

  test('every stored detail passes the leak guard, and the rows are capped', () => {
    const r = safeRow(row('connector:crm', 'connector_test:x', 'failing', 'failed for someone@example.test with Bearer abcdefghijkl1234 at https://crm.example.test/a?token=1'));
    expect(findLeaks(JSON.stringify(r), ['someone@example.test', 'abcdefghijkl1234', 'crm.example.test'])).toEqual([]);
    const many = Array.from({ length: MAX_ROWS + 5 }, (_, i) => row(`report:r${i}`, 'report_build', 'working', 'ok'));
    const capped = capRows(many);
    expect(capped).toHaveLength(MAX_ROWS + 1);
    expect(capped.at(-1)).toMatchObject({ status: 'skipped', detail: '5 more rows are not shown' });
  });

  test('a blocking skip keeps its flag through the leak guard and the cap; a neutral skip has none', () => {
    expect(safeRow(skip('connector:crm', 'connector_test:x', 'rate limited', true))).toMatchObject({ status: 'skipped', blocking: true });
    expect(safeRow(skip('connector:crm', 'connector_test:x', 'write operation')).blocking).toBeUndefined();
    const many = Array.from({ length: MAX_ROWS + 1 }, (_, i) => row(`report:r${i}`, 'report_build', 'working', 'ok'));
    expect(capRows(many).at(-1)).toMatchObject({ status: 'skipped', blocking: true });
  });

  test('an object of a kind verify has no check for gets a row: a caller of a changed function is blocking, a changed structural object is one neutral row per kind', () => {
    const changed = ['function:odo_check', 'table:cars', 'column:cars.reg', 'column:cars.vin', 'rule:direct', 'workflow:w', 'mystery:m1'];
    const callers = ['workflow:w', 'rule:late_fee', 'column:cars.fee'];
    const rows = unhandledRows(changed, callers);
    expect(rows.find((r) => r.objectId === 'rule:late_fee')).toMatchObject({ status: 'skipped', blocking: true, detail: expect.stringContaining('no verify check for kind rule') });
    expect(rows.find((r) => r.objectId === 'column:cars.fee')).toMatchObject({ status: 'skipped', blocking: true });
    expect(rows.find((r) => r.objectId === 'mystery:m1')).toMatchObject({ blocking: true });
    expect(rows.filter((r) => r.objectId === 'column:*')).toEqual([expect.objectContaining({ status: 'skipped', detail: expect.stringContaining('2 changed') })]);
    expect(rows.find((r) => r.objectId === 'column:*')!.blocking).toBeUndefined();
    expect(rows.find((r) => r.objectId === 'rule:*')!.blocking).toBeUndefined();
    expect(rows.find((r) => r.objectId === 'table:*')!.blocking).toBeUndefined();
    expect(rows.some((r) => r.objectId.startsWith('workflow:'))).toBe(false);
    expect(rows.some((r) => r.objectId === 'function:odo_check')).toBe(false);
  });
});
