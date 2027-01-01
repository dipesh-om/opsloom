import { buildRegistry, type ConsumerDefinition, consumerMetadataOf, QueueConsumer, type QueueConsumerOptions } from './consumer.decorator';
import { DEFAULT_JOBS_CONFIG, jobsConfigFromEnv, parseConcurrencyOverrides } from './jobs.config';
import type { QueueName } from './queues';

// Track N Task 5: the consumer registry built at bootstrap (C1/N-5: exactly one handler per (queue, kind)).

const consumer = (queue: string, kinds: string[], opts: Partial<QueueConsumerOptions> = {}): ConsumerDefinition => ({
  queue,
  opts: { kinds, ...opts },
  handler: { handle: async () => undefined },
});

describe('[platform] queue consumer registry', () => {
  test('two consumers for the same queue and kind fail bootstrap', () =>
    expect(() => buildRegistry([consumer('wb_jobs', ['notify']), consumer('wb_jobs', ['notify'])])).toThrow('duplicate_consumer: wb_jobs/notify'));

  test('a kind routed to another queue is refused', () => expect(() => buildRegistry([consumer('wb_jobs', ['inflow.page'])])).toThrow(/inflow_jobs/));

  test('an unknown kind is refused', () => expect(() => buildRegistry([consumer('wb_jobs', ['nope'])])).toThrow('unknown_kind: nope'));

  test('perWorkspaceConcurrency on the decorator overrides JOBS_CONFIG default for that consumer', () => {
    const [custom] = buildRegistry([consumer('wb_events', ['row.created'], { perWorkspaceConcurrency: 5 })]);
    expect(custom.perWorkspaceConcurrency).toBe(5);
    const [plain] = buildRegistry([consumer('wb_events', ['row.created'])]);
    expect(plain.perWorkspaceConcurrency).toBe(DEFAULT_JOBS_CONFIG.perWorkspaceConcurrency);
  });

  test('a queue-wide override never raises a consumer that declares its own value; it can lower it; <queue>/<kind> can raise', () => {
    const cfg = (o: Record<string, number>) => ({ ...DEFAULT_JOBS_CONFIG, perWorkspaceConcurrencyOverrides: o });
    const one = () => consumer('wb_events', ['row.created'], { perWorkspaceConcurrency: 1 });
    expect(buildRegistry([one()], cfg({ wb_events: 4 }))[0].perWorkspaceConcurrency).toBe(1);
    expect(buildRegistry([consumer('wb_events', ['row.created'], { perWorkspaceConcurrency: 5 })], cfg({ wb_events: 3 }))[0].perWorkspaceConcurrency).toBe(3);
    expect(buildRegistry([consumer('wb_events', ['row.created'])], cfg({ wb_events: 4 }))[0].perWorkspaceConcurrency).toBe(4);
    expect(buildRegistry([one()], cfg({ 'wb_events/row.created': 4 }))[0].perWorkspaceConcurrency).toBe(4);
  });

  test('cluster overrides (FF1): <queue>/<kind> beats <queue> beats the decorator beats default', () => {
    const cfg = (o: Record<string, number>) => ({ ...DEFAULT_JOBS_CONFIG, perWorkspaceConcurrencyOverrides: o, perWorkspaceConcurrency: o.default ?? 2 });
    const c = () => consumer('wb_events', ['row.created'], { perWorkspaceConcurrency: 5 });
    expect(buildRegistry([c()], cfg({}))[0].perWorkspaceConcurrency).toBe(5);
    expect(buildRegistry([c()], cfg({ wb_events: 3 }))[0].perWorkspaceConcurrency).toBe(3); // lowers 5 to 3
    expect(buildRegistry([c()], cfg({ wb_events: 3, 'wb_events/row.created': 1 }))[0].perWorkspaceConcurrency).toBe(1);
    expect(buildRegistry([consumer('wb_events', ['row.created'])], cfg({ default: 4 }))[0].perWorkspaceConcurrency).toBe(4);
  });

  test('an unknown override key refuses to boot', () => {
    const cfg = (o: Record<string, number>) => ({ ...DEFAULT_JOBS_CONFIG, perWorkspaceConcurrencyOverrides: o });
    expect(() => buildRegistry([consumer('wb_events', ['row.created'])], cfg({ wb_evnts: 1 }))).toThrow('invalid_concurrency_override: wb_evnts');
    expect(() => buildRegistry([consumer('wb_events', ['row.created'])], cfg({ 'wb_events/nope': 1 }))).toThrow('invalid_concurrency_override');
  });

  test('JOBS_PER_WORKSPACE_CONCURRENCY is a strict JSON object of positive integers', () => {
    expect(parseConcurrencyOverrides(undefined)).toEqual({});
    expect(parseConcurrencyOverrides('{"default":3,"wb_maintenance":1}')).toEqual({ default: 3, wb_maintenance: 1 });
    for (const bad of ['[]', 'nope', '{"default":0}', '{"default":1.5}', '{"Bad Key":1}', '{"default":"2"}']) expect(() => parseConcurrencyOverrides(bad)).toThrow(/JOBS_PER_WORKSPACE_CONCURRENCY/);
    expect(jobsConfigFromEnv({ MAX_JOB_AGE: 1, QUEUE_DEPTH_PAUSE: 1, JOBS_PER_WORKSPACE_CONCURRENCY: { default: 3 } }).perWorkspaceConcurrency).toBe(3);
  });

  test('a consumer without handle is refused', () =>
    expect(() => buildRegistry([{ queue: 'wb_jobs', opts: { kinds: ['notify'] }, handler: {} as never }])).toThrow('invalid_consumer: wb_jobs/notify'));

  test('a consumer with no kinds or a bad perWorkspaceConcurrency is refused', () => {
    expect(() => buildRegistry([consumer('wb_jobs', [])])).toThrow(/invalid_consumer: wb_jobs/);
    expect(() => buildRegistry([consumer('wb_jobs', ['notify'], { perWorkspaceConcurrency: 0 })])).toThrow(/invalid_consumer: wb_jobs/);
  });

  test('queue names are validated at bootstrap (config and consumers)', () => {
    const routes = { ...DEFAULT_JOBS_CONFIG.routes, 'x.kind': 'Bad-Queue; drop' };
    expect(() => buildRegistry([], { ...DEFAULT_JOBS_CONFIG, routes })).toThrow(/invalid_queue_name/);
    const dlqOf = { ...DEFAULT_JOBS_CONFIG.dlqOf, wb_test: 'x' };
    expect(() => buildRegistry([], { ...DEFAULT_JOBS_CONFIG, dlqOf })).toThrow(/invalid_queue_name/);
  });

  test('a queue without a dead-letter queue is refused', () => {
    const routes = { ...DEFAULT_JOBS_CONFIG.routes, 'test.ok': 'wb_test' };
    expect(() => buildRegistry([consumer('wb_test', ['test.ok'])], { ...DEFAULT_JOBS_CONFIG, routes })).toThrow('no_dlq: wb_test');
    const ok = buildRegistry([consumer('wb_test', ['test.ok'])], { ...DEFAULT_JOBS_CONFIG, routes, dlqOf: { ...DEFAULT_JOBS_CONFIG.dlqOf, wb_test: 'wb_dlq' } });
    expect(ok[0]).toMatchObject({ queue: 'wb_test', kinds: ['test.ok'] });
  });

  test('@QueueConsumer records its queue and options on the class', () => {
    @QueueConsumer('wb_jobs', { kinds: ['notify'], perWorkspaceConcurrency: 3 })
    class NotifyHandler {
      async handle(): Promise<void> {}
    }
    expect(consumerMetadataOf(new NotifyHandler())).toEqual({ queue: 'wb_jobs' satisfies QueueName, opts: { kinds: ['notify'], perWorkspaceConcurrency: 3 } });
    expect(consumerMetadataOf({})).toBeUndefined();
  });

  // Task 13d (Rev 7 H1): a handler implements handle XOR all of prepare/perform/finish
  test('a handler with both handle and prepare, or only prepare, fails bootstrap', () => {
    const handle = async () => undefined;
    const prepare = async () => null;
    const perform = async () => undefined;
    const finish = async () => undefined;
    const with_ = (handler: object): ConsumerDefinition => ({ queue: 'wb_jobs', opts: { kinds: ['connector'] }, handler: handler as never });
    expect(() => buildRegistry([with_({ handle, prepare })])).toThrow('invalid_consumer: wb_jobs/connector');
    expect(() => buildRegistry([with_({ prepare })])).toThrow('invalid_consumer');
    expect(() => buildRegistry([with_({ prepare, perform })])).toThrow('invalid_consumer: wb_jobs/connector');
    expect(() => buildRegistry([with_({ handle, prepare, perform, finish })])).toThrow('invalid_consumer: wb_jobs/connector');
    const [ok] = buildRegistry([with_({ prepare, perform, finish })]);
    expect(ok.threePhase).toBe(true);
    expect(buildRegistry([with_({ handle })])[0].threePhase).toBe(false);
  });
});
