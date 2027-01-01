import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Config } from 'jest';
import { swcTransform, transformIgnorePatterns } from '../jest.config.ts';

// Local env for integration runs: process env wins, then apps/server/.env.test.local, then .env.test (both gitignored
// by the root .gitignore). Loaded here so the (single, runInBand) test process sees it before any module reads env.
for (const file of ['.env.test.local', '.env.test']) {
  const path = resolve(import.meta.dirname, '..', file);
  if (existsSync(path)) process.loadEnvFile(path);
}

const config: Config = {
  rootDir: '..',
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/test/setup-int-env.ts'],
  testMatch: ['<rootDir>/test/integration/**/*.int-spec.ts', '<rootDir>/test/contract/**/*.contract-spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'mjs', 'json'],
  transform: swcTransform,
  transformIgnorePatterns,
  // a loaded CI runner (load 40-80) took the 30 s limit on plain slowness (create-user, ledger hook): runs are --runInBand, so a roomy limit costs nothing when green
  // (jest has no separate hook option: beforeAll/afterAll take this limit, so it is 120 s, the hook figure the board asked for)
  testTimeout: 120_000,
  // --shard=N/M takes its files from test/shard/shard-map.json (balanced by recorded duration), not jest's equal-count sha1 slices
  testSequencer: '<rootDir>/test/shard/sequencer.mjs',
  reporters: [
    'default',
    '<rootDir>/test/slowest-reporter.cjs',
    [
      'jest-junit',
      {
        outputDirectory: '<rootDir>/../../.test-results',
        outputName: 'server-int.xml',
        classNameTemplate: '{classname}',
        titleTemplate: '{title}',
        ancestorSeparator: ' › ',
        suiteNameTemplate: '{filepath}',
        addFileAttribute: 'true',
        reportTestSuiteErrors: 'true',
      },
    ],
  ],
};

export default config;
