import type { Config } from 'jest';

// @swc/jest compiles the server's TS and the workspace source packages (@wb/types resolves through its symlink to
// packages/types/src/*.ts, outside node_modules, so the default transformIgnorePatterns already transform it).
export const swcTransform: Config['transform'] = {
  '^.+\\.(t|j|mj)s$': [
    '@swc/jest',
    {
      swcrc: false, // .swcrc is the build config (it excludes *.spec.ts)
      jsc: {
        target: 'es2022',
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
      },
      module: { type: 'commonjs' },
    },
  ],
};

// ESM-only dependencies (NestJS 12, kysely ≥ 0.29, jose 6) are compiled to CommonJS for Jest's module system too. At run time
// Node 24 loads them through require(esm).
export const transformIgnorePatterns = ['/node_modules/(?!(@nestjs|nestjs-pino|kysely|jose|better-auth|@better-auth|better-call|@better-fetch|@noble|nanostores|defu|rou3)/)'];

const config: Config = {
  rootDir: '.',
  testEnvironment: 'node',
  // jest's 5 s default failed worker-pool and queue specs on a loaded runner
  testTimeout: 20_000, // hooks take this limit too (jest has no separate hook option)
  // jest's default is cores-1 workers: on a shared runner (13 jobs on 32 cores) every job fought for every core and the pool and tests-runner specs timed out
  maxWorkers: 4,
  testMatch: ['<rootDir>/src/**/*.spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'mjs', 'json'],
  transform: swcTransform,
  transformIgnorePatterns,
  reporters: [
    'default',
    [
      'jest-junit',
      {
        outputDirectory: '<rootDir>/../../.test-results',
        outputName: 'server-unit.xml',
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
