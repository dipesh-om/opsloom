# Contributing

## Branches and pull requests

- Branch from `main`. Name the branch after the change (for example `fix-grid-scroll`).
- Keep a pull request to one change. Describe what moved and how you checked it.
- Push with plain pushes and add new commits; do not rewrite shared history.

## Checks

Run these before you push:

```bash
npm test                # turbo test across workspaces, then the script tests
npm run test:scripts    # the script tests on their own
npm run docs:check      # docs structure checks and feature-doc content rules
```

Integration, database and end-to-end suites need a local stack; see [run the stack locally](docs/guides/run-the-stack-locally.md) and [platform test layers](docs/testing/platform-test-layers.md).

## Documentation

Docs live in `docs/`; the map is [docs/README.md](docs/README.md). Use relative links, fictional data only (`@example.com` addresses), and no personal paths. `npm run docs:check` fails on broken links and personal data.

The diagrams are drawn by the maintainers. If your change makes one wrong, say so in the pull request.


## Commit style

Write a short imperative subject (`fix grid scroll on resize`). Add a body when the reason is not obvious. One logical change per commit.
