import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * H3: the queue backend (the outbox, BullMQ and scheduler_runs) is reached only through `PlatformQueues`. No file under
 * `modules/platform/` other than `platform-queues.ts` may name `pgmq.` or `cron.` (SQL helpers are called by their
 * `private.platform_*` names, which never contain those tokens).
 */
const DIR = __dirname;

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

const FORBIDDEN = /\b(pgmq|cron)\.|(['"`])(pgmq|cron)\2/;

describe('[platform-admin] platform queue access (H3)', () => {
  const files = walk(DIR).filter((f) => /\.(ts|sql)$/.test(f) && !['platform-queues.ts', 'platform-queues.lint.spec.ts'].includes(basename(f)));

  test('there are platform files to check', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  test('no platform file other than platform-queues.ts contains "pgmq." or "cron." or a quoted pgmq/cron literal', () => {
    const offenders = files.filter((f) => FORBIDDEN.test(readFileSync(f, 'utf8'))).map((f) => f.slice(DIR.length + 1));
    expect(offenders).toEqual([]);
  });

  test('the pattern catches what it must', () => {
    expect(FORBIDDEN.test('select pgmq.send(1)')).toBe(true);
    expect(FORBIDDEN.test('from cron.job')).toBe(true);
    expect(FORBIDDEN.test("const q = 'pgmq'")).toBe(true);
    expect(FORBIDDEN.test('const q = "cron"')).toBe(true);
    expect(FORBIDDEN.test('private.platform_queue_stats')).toBe(false);
  });
});
