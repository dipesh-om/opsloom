# Reference

Lookup pages for the platform. The pages marked generated are written from the code by `node scripts/docs/reference.mjs`; CI fails when one is out of date, so change the source and regenerate rather than editing the page.

- [api/](api/README.md): the REST API, by tag, with the full [OpenAPI document](api/openapi.json). Generated from a running server's `/v1/openapi.json`.
- [cli.md](cli.md): the `wb` command line, one row per usage line. Generated from `wb --help`.
- [file-formats.md](file-formats.md): the YAML files of a workspace package, their paths and required fields. Generated from the JSON Schemas in `packages/config-format`.
- [environment-variables.md](environment-variables.md): every variable the server reads, with type and default. Generated from `EnvSchema`.
- [permissions.md](permissions.md): the workspace and platform permission keys. Generated from `@wb/types`.
- [features/](features/access.md): one page per feature area, hand-written and checked by `scripts/docs-check.ts`.

To regenerate the offline pages: `node scripts/docs/reference.mjs --only cli,schemas,env,permissions`. To regenerate the API pages, start a server on a stack you own, then run `PLATFORM_URL=<its API URL> npm run docs:openapi && node scripts/docs/reference.mjs --only api --openapi .test-results/openapi.json`.

Back to the [docs landing page](../README.md).
