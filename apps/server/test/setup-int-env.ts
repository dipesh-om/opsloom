// Runs in every int spec before it loads: no background workers (outbox relay, BullMQ workers, system schedulers) unless the spec asks.
// `createTestApp({ workers: true })` sets 'all' itself; a spec that builds AppModule on its own gets this instead of the production default ('all').
process.env.WORKER_MODE = 'api';
