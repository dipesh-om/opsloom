// `node dist/cli/workspace-files.js --workspace <id> --list files.json --bucket <name>=<source>:<target> [--bucket ...] [--execute]`: see workspace-files.run.ts.
import { runCli } from './workspace-files.run';

runCli(process.argv.slice(2), process.env).then(
  ({ code, out, err }) => {
    out.forEach((l) => console.log(l));
    err.forEach((l) => console.error(l));
    process.exit(code);
  },
  (e: unknown) => {
    // class name only: a message could echo a location
    console.error(`failed: ${e instanceof Error ? e.name : 'Error'}`);
    process.exit(1);
  },
);
