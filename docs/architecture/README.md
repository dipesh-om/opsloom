# Architecture

How the platform is put together, at four levels of detail, plus the decisions and design notes behind it. Code is the source
of truth: where a page and the code differ, the code wins and the page is wrong.

## What is here

| Folder | What it holds |
| --- | --- |
| `atlas/` (see below) | the diagrams, levels L1 to L4 (below) |
| [decisions/](decisions/README.md) | one page per design decision and why it was made |
| [deep-dives/](deep-dives/README.md) | prose guides to how the pieces fit, in reading order; start with [overview.md](deep-dives/overview.md) |
| [design/](design/) | design notes for individual changes |

Field-level reference (endpoints, limits, error codes) is in [`docs/reference/features/`](../reference/features/).

## The atlas: levels L1 to L4

Diagrams are named `l<level>-<name>`, so the index groups them by level. Zoom in from L1 to L4.

| Level | Shows | Read it for |
| --- | --- | --- |
| L1, context | the platform, its users (builders, operators, platform admins) and the systems around it (identity, storage, payment providers, connectors, email and SMS) | what the platform is and who and what touches it |
| L2, containers | the builder, ops and admin apps; the server; workers and queues; Postgres; Redis; object storage; the deployment VM and the CI runners | what runs where and how the pieces talk |
| L3, components | one diagram per server module, app and package: its controllers, services, consumers and ports, plus the edges to other modules, Postgres, Redis and storage. Not a class diagram | where to change a module and what depends on it |
| L4, behaviour | sequences, lifecycles and dataflows of one behaviour, such as firing a transition or a report build | what happens, in order, for one operation |

Every diagram element cites the source files it was traced from. The diagrams open as standalone HTML pages (dark and light
themes, export to image); the index page in `atlas/` lists them.

## How diagrams are made

A diagram is a pair in a diagram folder (`atlas/` here, and the folders of the concepts and scenarios pages):

- `src/<name>.json`: the input for archify, traced from code, with `sources[].path` on each element;
- `<name>.html`: archify's output. Never edit it by hand;
- `src/TYPES.txt`: one `<name> <type>` line per diagram, with the type one of `architecture`, `workflow`, `sequence`,
  `dataflow` or `lifecycle`.

`scripts/docs/diagram.mjs` has two commands (archify 3.0.1 is pinned in `scripts/docs/lib/archify.mjs`; point `ARCHIFY_HOME` at
it, or pass `--archify <dir>`):

```bash
node scripts/docs/diagram.mjs stamp <folder>/src/<name>.json      # record the repository URL and the revision it was drawn at
node scripts/docs/diagram.mjs finalize <folder>/src/<name>.json   # archify finalize: writes <folder>/<name>.html
node scripts/docs/index.mjs <folder>                              # write <folder>/index.html from TYPES.txt
```

`stamp` writes `meta.repository` (URL, provider, and the `merge-base` of `HEAD` and `origin/main` as `revision`) into the JSON.
`finalize` needs `ARCHIFY_CHROME` set (for example to `~/.local/bin/archify-chrome`) and renders with `--quality showcase`.

## The staleness rule

`node scripts/docs/check.mjs` (run by `npm run docs:check`) keeps diagrams honest:

- `diagram-pairs`: every JSON has an HTML and a `TYPES.txt` line, and the reverse;
- `diagram-render`: the HTML equals a fresh archify render of its JSON;
- `diagram-sources`: the stamped revision is an ancestor of `HEAD`, there is at least one source, and every cited source exists;
- `diagram-stale`: a cited source that changed after the stamped revision, more than 30 days before `HEAD`
  (`--stale-days <n>` changes the limit), is a finding. The fix is to redraw the diagram, or re-verify it against the code and
  run `stamp` again;
- `atlas-coverage`: every server module under `apps/server/src/modules/`, and every app and package, is cited by at least one
  `atlas/src/l3-*.json`;
- `index`: `index.html` is up to date.

Run a subset with `--only`, for example `node scripts/docs/check.mjs --only diagram-pairs,diagram-sources,index`.
