import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Config } from 'jest';
import { swcTransform, transformIgnorePatterns } from '../jest.config.ts';

// Perf suites (`WB_PERF=1 npm -w @wb/server run test:perf`): a 1M-row table under load, minutes long, never part of the
// normal unit/integration runs (their testMatch does not reach test/perf). Same local env loading as the integration config.
for (const file of ['.env.test.local', '.env.test']) {
  const path = resolve(import.meta.dirname, '..', file);
  if (existsSync(path)) process.loadEnvFile(path);
}

const config: Config = {
  rootDir: '..',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/test/perf/**/*.perf-spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: swcTransform,
  transformIgnorePatterns,
  testTimeout: 3_600_000,
};

export default config;
