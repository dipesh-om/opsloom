type Env = Record<string, string | undefined>;

/**
 * The URL of a service of YOUR stack, from the first of `names` that is set in `env`. There is no default on purpose: the ports
 * 3001-3005 belong to whoever else runs on this box, so a missing variable is an error, never a fallback onto them.
 */
export function urlFrom(env: Env, ...names: string[]): string {
  for (const n of names) {
    const v = env[n];
    if (v) return v;
  }
  throw new Error(`${names.join(' or ')} is not set: the e2e suites have no default server, export the URL of the stack you own (never the ports 3001-3005)`);
}

export const envUrl = (...names: string[]): string => urlFrom(process.env, ...names);
