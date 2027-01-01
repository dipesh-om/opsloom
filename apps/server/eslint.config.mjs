// The engine's module boundaries (Track D, Task 18b; 02 §3 "Module split"), enforced with `no-restricted-imports`. This is the only
// rule `@wb/server` lints. Patterns are regexes on the import specifier (a relative path): `dir(except...)` forbids every file under `dir/` but the listed leaves.
//
//   engine core (`engine/*.ts`, `engine/jobs/**`)  imports nothing from `pipeline/`, `automation/`, `timers/`
//   `pipeline/`                                    imports nothing from `automation/`, `timers/`
//   `automation/` and `timers/`                    do not import each other
//   outside `modules/engine`                       imports only `engine/engine.module` and `engine/engine.service`
//
// Allow-listed leaves (recorded deviations; each is a pure helper or a token module with no engine providers behind it):
//   core -> `pipeline/start-checks`, `pipeline/effects/effects-validate` (the publish-time validators share their code with the pipeline);
//   pipeline, timers -> `automation/notification.port`, `automation/handlers/support`; pipeline -> `automation/emitters`.
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';

const restrict = (message, regexes) => ({ 'no-restricted-imports': ['error', { patterns: regexes.map((regex) => ({ regex, message })) }] });
// forbids `<dir>/...` unless the rest of the specifier is one of the allowed leaves
const under = (dir, ...allowed) => `(^|/)${dir}/${allowed.length ? `(?!(?:${allowed.join('|')})$)` : ''}`;
const ts = { languageOptions: { parser: tsParser }, plugins: { '@typescript-eslint': tsPlugin }, linterOptions: { reportUnusedDisableDirectives: 'off' } };
const ENGINE = 'src/modules/engine';
const SUPPORT = ['notification\\.port', 'handlers/support'];

export default [
  { ignores: ['dist/**', 'node_modules/**'] },
  {
    files: [`${ENGINE}/*.ts`, `${ENGINE}/jobs/**/*.ts`],
    ignores: [`${ENGINE}/engine.module.ts`, `${ENGINE}/engine.service.ts`, `${ENGINE}/engine-modules.spec.ts`],
    ...ts,
    rules: restrict('Engine core files import nothing from pipeline/, automation/, timers/ (02 §3 Module split).', [
      under('pipeline', 'start-checks', 'effects/effects-validate'),
      under('automation'),
      under('timers'),
    ]),
  },
  {
    files: [`${ENGINE}/pipeline/**/*.ts`],
    ...ts,
    rules: restrict('pipeline/ imports nothing from automation/ or timers/ (use RUN_MOVE_HOOKS and the ports).', [under('automation', ...SUPPORT, 'emitters'), under('timers')]),
  },
  {
    files: [`${ENGINE}/automation/**/*.ts`],
    ...ts,
    rules: restrict('automation/ and timers/ do not import each other.', [under('timers')]),
  },
  {
    files: [`${ENGINE}/timers/**/*.ts`],
    ...ts,
    rules: restrict('automation/ and timers/ do not import each other.', [under('automation', ...SUPPORT)]),
  },
  {
    files: ['src/**/*.ts'],
    ignores: [`${ENGINE}/**`],
    ...ts,
    rules: restrict('Import the engine only through its façade: engine/engine.module and engine/engine.service.', [under('engine', 'engine\\.module', 'engine\\.service')]),
  },
];
