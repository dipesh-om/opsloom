import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { Type } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { AutomationModule } from './automation/automation.module';
import { OutboxRunMoveHook } from './automation/outbox';
import { EngineCoreModule } from './engine-core.module';
import { ENV } from '../../config/env';
import { EngineModule } from './engine.module';
import { EngineService } from './engine.service';
import { PipelineModule } from './pipeline/pipeline.module';
import { RUN_MOVE_HOOKS, RunMove, type RunMoveHook } from './pipeline/run-move';
import { TimersModule } from './timers/timers.module';
import { TimersCancelHook, TimersScheduleHook } from './timers/timers.service';
import { AVAILABLE_TRANSITIONS, ROW_CREATE_HOOK, RUN_SUMMARY, AvailableTransitionsBinding, RowCreateHookBinding, RunSummaryBinding } from '../rows/ports';
import { RUN_READ_ACCESS, RunReadAccessBinding } from '../integrations/run-access.port';

/** Every provider the module under test does not declare (the global DbModule, RealtimeModule, ...) is a recording stub. */
const STORAGE_ENV: Record<string, string> = { NODE_ENV: 'test', STORAGE_LOCAL_DIR: '/tmp/wb-engine-modules-spec', STORAGE_TOKEN_SECRET: 'engine-modules-spec-secret-0123456789abcdef' };
const externalPortsOnly = (token?: unknown): unknown => {
  const stub: unknown = new Proxy(function stubFn() {}, { get: (_t, k) => (k === 'then' ? undefined : k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub as object });
  // the env is read eagerly by `StorageService` (it validates the storage settings), so it needs real values for those
  if (token === ENV) return new Proxy(function envStub() {}, { get: (_t, k) => (typeof k === 'string' && k in STORAGE_ENV ? STORAGE_ENV[k] : (stub as Record<PropertyKey, unknown>)[k]) });
  return stub;
};

const compile = (m: Type<unknown>): Promise<TestingModule> => Test.createTestingModule({ imports: [m] }).useMocker(externalPortsOnly).compile();

describe('[engine] module boundaries', () => {
  test.each([['EngineCoreModule', EngineCoreModule], ['PipelineModule', PipelineModule], ['AutomationModule', AutomationModule], ['TimersModule', TimersModule]] as const)('%s compiles with only its declared imports', async (_name, m) => {
    const mod = await compile(m);
    expect(mod).toBeDefined();
    await mod.close();
  });

  test('EngineModule exports only EngineService and binds the four ports', async () => {
    expect(Reflect.getMetadata('exports', EngineModule)).toEqual([EngineService]);
    const mod = await compile(EngineModule);
    try {
      mod.get(EngineModule).onModuleInit();
      const pick = <T>(token: unknown): T => mod.get<T>(token as never, { strict: false });
      expect(pick<RunSummaryBinding>(RunSummaryBinding).isBound()).toBe(true);
      expect(pick<AvailableTransitionsBinding>(AvailableTransitionsBinding).isBound()).toBe(true);
      expect(pick<RunReadAccessBinding>(RunReadAccessBinding).isBound()).toBe(true);
      // the tokens resolve to the bindings, which now run D's implementations (not A's and O's defaults)
      expect(pick(RUN_SUMMARY)).toBeInstanceOf(RunSummaryBinding);
      expect(pick(RUN_READ_ACCESS)).toBeInstanceOf(RunReadAccessBinding);
      expect(typeof pick(AVAILABLE_TRANSITIONS)).toBe('function');
      // ROW_CREATE_HOOK: bound by the engine's `RowCreateHookImpl` in its own `onModuleInit` (exactly once)
      pick<{ onModuleInit(): void }>((await import('./pipeline/row-create.hook')).RowCreateHookImpl).onModuleInit();
      expect(pick<RowCreateHookBinding>(RowCreateHookBinding).isBound()).toBe(true);
      expect(typeof pick(ROW_CREATE_HOOK)).toBe('function');
      expect(() => pick<RunSummaryBinding>(RunSummaryBinding).bind({} as never)).toThrow(/already bound/);
    } finally {
      await mod.close();
    }
  });

  test('applyMove calls the move hooks in the fixed order', async () => {
    const mod = await compile(EngineModule);
    try {
      const hooks = mod.get<RunMoveHook[]>(RUN_MOVE_HOOKS as never, { strict: false });
      const byClass = [mod.get(TimersScheduleHook, { strict: false }), mod.get(OutboxRunMoveHook, { strict: false }), mod.get(TimersCancelHook, { strict: false })];
      expect(hooks).toEqual(expect.arrayContaining(byClass)); // all three registered themselves, from two modules the pipeline does not import
      expect(hooks).toHaveLength(3);
      const seen: string[] = [];
      for (const h of byClass) jest.spyOn(h, 'onMove').mockImplementation(async () => void seen.push(`${h.constructor.name}:${h.order}`));
      const run = { id: 'r', workspace_id: 'w', lock_version: 1, context: {} };
      // a transaction that answers every update/insert chain with the row it would return
      const chain = (value: unknown): unknown => new Proxy({}, { get: (_t, k) => (k === 'executeTakeFirst' || k === 'executeTakeFirstOrThrow' ? async () => value : () => chain(value)) });
      const tx = { updateTable: () => chain({ ...run, lock_version: 2 }), insertInto: () => chain({ id: 'h' }), selectFrom: () => chain(undefined) };
      const to = { id: 's', kind: 'normal' };
      await mod.get(RunMove, { strict: false }).applyMove(tx as never, { run, from: null, to, transition: null, kind: 'start', actor: { kind: 'system', userId: null }, input: {}, contextPatch: {}, steps: null, note: null, chain: { depth: 0, rootRunId: 'r' } } as never);
      expect(seen).toEqual(['TimersCancelHook:10', 'OutboxRunMoveHook:20', 'TimersScheduleHook:30']);
    } finally {
      await mod.close();
    }
  });

  describe('the lint zones', () => {
    const serverRoot = path.resolve(__dirname, '../../..');
    /**
     * Lints each `[file, code]` as if it were the file `file` (relative to apps/server), in one ESLint process (loading the config is
     * slow); returns the rule ids reported per fixture.
     */
    const lintAll = (fixtures: [string, string][]): string[][] => {
      const script = `
        const { ESLint } = require('eslint');
        (async () => {
          const eslint = new ESLint({ cwd: ${JSON.stringify(serverRoot)} });
          const fixtures = JSON.parse(process.env.FIXTURES);
          const out = [];
          for (const [file, code] of fixtures) out.push((await eslint.lintText(code, { filePath: file })).flatMap((r) => r.messages.map((m) => m.ruleId ?? 'parse')));
          process.stdout.write(JSON.stringify(out));
        })();`;
      return JSON.parse(execFileSync('node', ['-e', script], { cwd: serverRoot, env: { ...process.env, FIXTURES: JSON.stringify(fixtures) }, encoding: 'utf8' })) as string[][];
    };
    const E = 'src/modules/engine';

    test('the lint zones reject a core → automation import (and the other forbidden directions), and allow the permitted ones', () => {
      const bad = 'no-restricted-imports';
      const imp = (name: string, from: string): string => `import { ${name} } from '${from}';\nexport const x = ${name};\n`;
      const fixtures: [string, string, string[]][] = [
        [`${E}/fixture.ts`, imp('Outbox', './automation/outbox'), [bad]], // core -> automation
        [`${E}/fixture.ts`, imp('PipelineService', './pipeline/pipeline.service'), [bad]], // core -> pipeline
        [`${E}/jobs/fixture.ts`, imp('TimersService', '../timers/timers.service'), [bad]], // core (jobs) -> timers
        [`${E}/pipeline/fixture.ts`, imp('Outbox', '../automation/outbox'), [bad]],
        [`${E}/pipeline/fixture.ts`, imp('TimersService', '../timers/timers.service'), [bad]],
        [`${E}/automation/fixture.ts`, imp('TimersService', '../timers/timers.service'), [bad]],
        [`${E}/timers/fixture.ts`, imp('Outbox', '../automation/outbox'), [bad]],
        ['src/modules/transitions/fixture.ts', imp('PipelineService', '../engine/pipeline/pipeline.service'), [bad]], // below the façade
        ['src/modules/transitions/fixture.ts', "import { EngineService } from '../engine/engine.service';\nimport { EngineModule } from '../engine/engine.module';\nexport const x = [EngineService, EngineModule];\n", []],
        [`${E}/automation/fixture.ts`, imp('PipelineService', '../pipeline/pipeline.service'), []],
        [`${E}/timers/fixture.ts`, imp('PipelineService', '../pipeline/pipeline.service'), []],
        [`${E}/pipeline/fixture.ts`, imp('GraphRepo', '../graph.repo'), []],
      ];
      expect(lintAll(fixtures.map(([f, c]) => [f, c]))).toEqual(fixtures.map(([, , want]) => want));
    });
  });
});
