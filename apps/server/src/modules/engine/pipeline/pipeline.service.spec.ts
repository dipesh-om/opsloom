import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JobFailure } from '../jobs/engine-job-runner';
import { PlatformError } from '../../../common/errors';
import { failureOf } from '../automation/handlers/support';
import { PIPELINE_DEADLINE_MS, type PipelineContext, withinDeadline } from './pipeline-context';
import { forceReason, HAND_FIRE_FORCEABLE, isLockContention, PipelineService } from './pipeline.service';
import { checksStage } from './stages/checks.stage';
import { preCallsStage } from './stages/pre-calls.stage';
import { transformsStage } from './stages/transforms.stage';

jest.mock('./stages/checks.stage');
jest.mock('./stages/pre-calls.stage');
jest.mock('./stages/transforms.stage');

/** Exposes stages 1-4b, the part of the pipeline the deadline governs. */
class Probe extends PipelineService {
  stages(p: PipelineContext, dryRun = false): Promise<void> {
    return this.stages1To4b(p, dryRun);
  }
}
const probe = (): Probe => new (Probe as unknown as new (...a: unknown[]) => Probe)(...Array<null>(15).fill(null));
const ctxAt = (deadlineMs: number): PipelineContext => {
  const startedAt = Date.now();
  return { steps: [], warnings: [], startedAt, deadlineAt: startedAt + deadlineMs } as unknown as PipelineContext;
};

describe('[engine] pipeline deadline', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(checksStage).mockReset().mockResolvedValue(undefined);
    jest.mocked(preCallsStage).mockReset().mockResolvedValue(undefined);
    jest.mocked(transformsStage).mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => jest.useRealTimers());

  test('the default deadline is 20 s', () => {
    expect(PIPELINE_DEADLINE_MS).toBe(20_000);
  });

  test('the default deadline spans stages 1-4b: pre-calls that use it up stop the next stage with 504 pipeline_timeout', async () => {
    jest.mocked(preCallsStage).mockImplementation(async () => {
      await jest.advanceTimersByTimeAsync(21_000);
    });
    const p = ctxAt(PIPELINE_DEADLINE_MS);
    const err = await probe().stages(p).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformError);
    expect(err).toMatchObject({ code: 'pipeline_timeout', status: 504, details: { stage: 'checks' } });
    expect((err as PlatformError).details).toMatchObject({ elapsedMs: expect.any(Number) });
    expect(transformsStage).not.toHaveBeenCalled();
    expect(p.steps.at(-1)).toMatchObject({ stage: 'checks', status: 'failed' });
  });

  test('the deadline is checked before the first stage too, and a dry run does not turn it into a step', async () => {
    const p = ctxAt(0);
    await expect(probe().stages(p, true)).rejects.toMatchObject({ code: 'pipeline_timeout', details: { stage: 'checks' } });
    expect(checksStage).not.toHaveBeenCalled();
  });

  test('stages inside the deadline all run', async () => {
    await probe().stages(ctxAt(PIPELINE_DEADLINE_MS));
    expect(checksStage).toHaveBeenCalledTimes(2);
    expect(preCallsStage).toHaveBeenCalledTimes(1);
    expect(transformsStage).toHaveBeenCalledTimes(1);
  });

  test('for a job-driven fire pipeline_timeout is a retryable JobFailure', () => {
    const f = failureOf(new PlatformError('pipeline_timeout', 'too slow', { stage: 'pre_calls', elapsedMs: 20_001 }));
    expect(f).toBeInstanceOf(JobFailure);
    expect((f as JobFailure).permanent).not.toBe(true);
  });
});

describe('[engine] withinDeadline', () => {
  test('an already aborted signal rejects at once with pipeline_timeout, without running the work', async () => {
    const ac = new AbortController();
    ac.abort();
    const work = jest.fn().mockResolvedValue(1);
    const p = { startedAt: Date.now(), deadlineAt: Date.now() + 10_000, signal: ac.signal };
    await expect(withinDeadline(p, 'transforms', work)).rejects.toMatchObject({ code: 'pipeline_timeout', details: { stage: 'transforms' } });
    expect(work).not.toHaveBeenCalled();
  });
});

describe('[engine] commit locks', () => {
  test('the commit stage takes no row lock of its own: RowWriter.lockRows is the only path', () => {
    const src = readFileSync(join(__dirname, 'stages/commit.stage.ts'), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    expect(src).toMatch(/rows\.lockRows\(/);
    expect(src).not.toMatch(/for\s+update/i); // raw SQL on data rows
    const uses = src.match(/\.forUpdate\(\)/g) ?? [];
    // only the engine's own tables (jobs, workflow_runs), never a data row
    expect(uses.length).toBeLessThanOrEqual(2);
    expect(src).not.toMatch(/physicalName[^\n]*for\s+update/i);
  });
});

describe('[engine] forced hand-fire reason', () => {
  test('is trimmed and kept when 1..2000 characters', () => {
    expect(forceReason('  Approved by the CFO  ')).toBe('Approved by the CFO');
    expect(forceReason('x'.repeat(2000))).toHaveLength(2000);
  });

  test('empty or whitespace-only, and over 2000 after trimming, are 422 validation_failed', () => {
    for (const bad of ['', '   \n\t ', 'x'.repeat(2001), `  ${'x'.repeat(2001)}  `]) {
      expect(() => forceReason(bad)).toThrow(expect.objectContaining({ code: 'validation_failed' }));
    }
  });

  test('only blocking checks are force-able: never the access condition', () => {
    expect([...HAND_FIRE_FORCEABLE]).toEqual(['checks']);
  });
});

describe('[engine] a commit that lost a lock race (isLockContention)', () => {
  const pg = (code: string): Error => Object.assign(new Error('pg'), { code, severity: 'ERROR' });
  test('a raw deadlock victim (40P01) and a lock timeout (55P03) are retryable', () => {
    expect(isLockContention(pg('40P01'))).toBe(true);
    expect(isLockContention(pg('55P03'))).toBe(true);
  });
  test('the mapped form (conflict + reason lock_contention, also with an effect added to its details) is retryable', () => {
    expect(isLockContention(new PlatformError('conflict', 'x', { reason: 'lock_contention', retryable: true }))).toBe(true);
    expect(isLockContention(new PlatformError('conflict', 'x', { reason: 'lock_contention', retryable: true, effect: 'successor' }))).toBe(true);
  });
  test('nothing else is: a unique violation, another conflict, a refusal, a plain error', () => {
    expect(isLockContention(pg('23505'))).toBe(false);
    expect(isLockContention(new PlatformError('conflict', 'x', { reason: 'ledger_post_replayed' }))).toBe(false);
    expect(isLockContention(new PlatformError('conflict', 'x'))).toBe(false);
    expect(isLockContention(new PlatformError('duplicate_key', 'x', { reason: 'lock_contention' }))).toBe(false);
    expect(isLockContention(new Error('boom'))).toBe(false);
    expect(isLockContention(undefined)).toBe(false);
  });
});
