// Feature tags of the test catalog (02-interfaces §9, verbatim and in that order).
//
// Every test carries exactly one of these: pgTAP files via `-- @feature <tag>`, node/Jest suites via
// `describe('[<tag>] …')`, Playwright via `test.describe('[<tag>] …')`. Each tag has one `docs/reference/features/<tag>.md`
// and one `docs/testing/catalog/<tag>.md`. tags.test.mjs re-reads §9 so the two cannot drift.

/** @type {readonly string[]} */
export const FEATURE_TAGS = Object.freeze([
  'data-model',
  'tables',
  'rows',
  'query',
  'workflows',
  'engine',
  'functions',
  'types',
  'inflow',
  'forms',
  'integrations',
  'collab',
  'tenancy',
  'access',
  'platform',
  'ops-ui',
  'builder-ui',
  'security',
  'testing',
  'platform-admin',
  'rules',
  'reports',
]);

/** Feature tag to its feature doc, relative to the repo root. @type {Readonly<Record<string, string>>} */
export const FEATURE_DOCS = Object.freeze(Object.fromEntries(FEATURE_TAGS.map((t) => [t, `docs/reference/features/${t}.md`])));
