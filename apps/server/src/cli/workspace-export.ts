// `node dist/cli/workspace-export.js --source <database> --workspace <slug> --out <directory> [--allow-active-runs] [--allow-active]`: see workspace-export.run.ts.
import { runCli } from './workspace-export.run';

runCli(process.argv.slice(2), process.env).then(
  ({ code, out, err }) => {
    out.forEach((l) => console.log(l));
    err.forEach((l) => console.error(l));
    process.exit(code);
  },
  (e: unknown) => {
    // class name only: a message could echo the connection string
    console.error(`failed: ${e instanceof Error ? e.name : 'Error'}`);
    process.exit(1);
  },
);
