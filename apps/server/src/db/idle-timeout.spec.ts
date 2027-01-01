import { configIdleTimeout, raiseConfigIdleTimeout } from './idle-timeout';

describe('[platform] configIdleTimeout', () => {
  test('unset or empty is no override', () => {
    expect(configIdleTimeout(undefined)).toBeNull();
    expect(configIdleTimeout('')).toBeNull();
  });

  test('an integer of milliseconds from 1000 to 300000 is used', () => {
    expect(configIdleTimeout('60000')).toBe('60000ms');
    expect(configIdleTimeout('1000')).toBe('1000ms');
    expect(configIdleTimeout('300000')).toBe('300000ms');
  });

  test('anything else is refused', () => {
    for (const bad of ['999', '300001', '0', '-5', '10s', '1.5', ' 5000', "5000'; drop table x; --", 'abc']) {
      expect(() => configIdleTimeout(bad)).toThrow(/CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS/);
    }
  });
});

describe('[platform] raiseConfigIdleTimeout', () => {
  const run = async (value: string | undefined): Promise<string[]> => {
    const saved = process.env.CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS;
    if (value === undefined) delete process.env.CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS;
    else process.env.CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS = value;
    const seen: string[] = [];
    try {
      await jest.isolateModulesAsync(async () => {
        const m = await import('./idle-timeout');
        const fake = {
          getExecutor: () => ({
            transformQuery: (n: unknown) => n,
            compileQuery: (n: { sqlFragments?: string[]; parameters?: { value?: unknown }[] }, id: unknown) => ({ query: {}, queryId: id, sql: (n.sqlFragments ?? []).join('?'), parameters: (n.parameters ?? []).map((q) => q.value) }),
            executeQuery: async (q: { sql: string; parameters: unknown[] }) => {
              seen.push(`${q.sql} ${JSON.stringify(q.parameters)}`);
              return { rows: [] };
            },
            withConnectionProvider: () => undefined,
          }),
        };
        await m.raiseConfigIdleTimeout(fake as never);
      });
    } finally {
      if (saved === undefined) delete process.env.CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS;
      else process.env.CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS = saved;
    }
    return seen;
  };
  test('runs no statement when the setting is unset', async () => {
    expect(await run(undefined)).toEqual([]);
  });
  test('sets the value local to the transaction, read at the first call', async () => {
    const seen = await run('45000');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/set_config\('idle_in_transaction_session_timeout'/);
    expect(seen[0]).toContain('45000ms');
  });
});
