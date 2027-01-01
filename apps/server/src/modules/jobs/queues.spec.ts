import { DLQ_OF, QUEUE_OF_KIND, queueForKind } from './queues';

describe('[platform] queue routing', () => {
  test('engine kinds go to wb_jobs', () => {
    for (const k of ['invoke', 'webhook', 'notify', 'create_row', 'update_row', 'connector', 'fire_transition', 'timer', 'payments.reconcile', 'invoker.reschedule']) {
      expect(queueForKind(k)).toBe('wb_jobs');
    }
  });

  test('table and inflow run events go to wb_events', () => {
    for (const k of [
      'row.created', 'row.updated', 'row.archived', 'row.restored',
      'inflow.run.started', 'inflow.run.succeeded', 'inflow.run.partial', 'inflow.run.failed', 'rows.upserted', 'ledger.posted',
    ]) {
      expect(queueForKind(k)).toBe('wb_events');
    }
  });

  test('inflow page kinds go to inflow_jobs; maintenance kinds to wb_maintenance', () => {
    expect(['inflow.page', 'inflow.csv_chunk', 'inflow.finish', 'inflow.reaped'].map(queueForKind)).toEqual(Array(4).fill('inflow_jobs'));
    const maintenance = ['purge_column', 'purge_table', 'purge_rows', 'build_index', 'change_type_backfill', 'calc_backfill', 'calc_recompute', 'rules_compare', 'audit_export', 'build_report', 'refresh_report', 'requeue_blanked_reports', 'config.plan', 'config.verify', 'ledger.balances.verify', 'sensitive.backfill'];
    expect(maintenance.map(queueForKind)).toEqual(Array(maintenance.length).fill('wb_maintenance'));
    // exactly these kinds, no unlisted one
    expect(Object.keys(QUEUE_OF_KIND).filter((k) => QUEUE_OF_KIND[k] === 'wb_maintenance').sort()).toEqual([...maintenance].sort());
  });

  test('channel.deliver goes to wb_platform (CE-I1: wb_jobs kinds all belong to the engine consumer)', () => expect(queueForKind('channel.deliver')).toBe('wb_platform'));
  test('secrets.rewrap goes to wb_platform (FF2: the KEK-rotation re-wrap fan-out)', () => expect(queueForKind('secrets.rewrap')).toBe('wb_platform'));

  test('notification_digest is not a routed kind (removed, C11)', () =>
    expect(() => queueForKind('notification_digest')).toThrow('unknown_kind: notification_digest'));

  test('an unknown kind throws', () => expect(() => queueForKind('nope')).toThrow('unknown_kind: nope'));

  test('inherited object keys are not kinds', () => {
    expect(() => queueForKind('toString')).toThrow('unknown_kind: toString');
    expect(() => queueForKind('__proto__')).toThrow('unknown_kind: __proto__');
  });

  test('no kind routes to a dead-letter queue', () => {
    expect(Object.values(QUEUE_OF_KIND)).not.toContain('wb_dlq');
    expect(Object.values(QUEUE_OF_KIND)).not.toContain('inflow_dlq');
  });

  test('dead letters go to inflow_dlq for inflow_jobs, else wb_dlq', () => {
    expect(DLQ_OF.inflow_jobs).toBe('inflow_dlq');
    expect(DLQ_OF.wb_jobs).toBe('wb_dlq');
    expect(DLQ_OF.wb_events).toBe('wb_dlq');
    expect(DLQ_OF.wb_maintenance).toBe('wb_dlq');
  });
});
