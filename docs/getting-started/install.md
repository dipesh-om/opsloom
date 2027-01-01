# Install and run a local stack

This page gets a working server, a database and the `wb` command line on your machine. It takes about 15 minutes.

1. Install Node.js (the version in `.nvmrc` or `package.json` engines). You also need Docker with the compose plugin: the stack script starts its own Postgres and Redis in containers, so you install neither. Then install the packages from the repository root.

   ```
   npm ci
   ```

2. Start the per-checkout stack. It picks a port block from the checkout name, starts Postgres and Redis, applies the migrations and loads the development seed. It writes the settings to `.env.stack`; do not paste that file anywhere.

   ```
   node scripts/stack.mjs up <name> <base>
   ```

   `<base>` is a three digit number such as `577`. The ports follow from it: `<base>01` builder, `<base>02` ops, `<base>03` API server, `<base>04` mocks, `<base>22` Postgres and `<base>79` Redis. Pick a base nobody else on the machine uses. Never use the shared ports 3001 to 3004.

3. Build and start the API server from `apps/server`. The first start creates the signing key for sessions: run it once with `IDENTITY_KEY_INIT=true` (the process exits when the key exists), then start it again without the flag.

   ```
   npx nest start
   ```

   Wait until `GET http://127.0.0.1:<base>03/health/ready` answers 200.

4. Create the first account. Sign-up is invite only, so the first owner is made on the command line. The password is the first line of standard input and is never an argument.

   ```
   node apps/server/dist/cli/create-user.js --email owner@example.test --name "Sample Owner" < password.txt
   ```

   See [identity](../architecture/deep-dives/identity.md) for the guards this command enforces.

5. Check the command line works.

   ```
   node packages/cli/bin/wb.mjs
   ```

   With no command it prints the usage and exits 1. The commands you will use are `login`, `init`, `pull`, `diff`, `plan`, `apply`, `status`, `verify`, `lint` and `test`. In the rest of the guides `wb` stands for `node packages/cli/bin/wb.mjs`.

6. When you are done, stop the stack.

   ```
   node scripts/stack.mjs down <name> <base>
   ```

   Then check that nothing still listens on your block, for example `ss -ltn | grep -c ":<base>"` prints 0.

Next: [Your first workspace in 10 minutes](first-workspace.md). For the environment variables and ports in more detail see [running the stack locally](../guides/run-the-stack-locally.md).
