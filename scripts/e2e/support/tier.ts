/** The seed tier an e2e run needs and the check against the stack's tier (design §6.1). Pure; global-setup.ts supplies the facts. */
export type Tier = 't1' | 't2';

/**
 * What is wrong with the stack for this run, or null. `stackTier` is the tier in `wb_stack.snapshot` (null when the stack was not
 * restored from a snapshot). A t2 stack satisfies a t1 run (T2 contains T1's shape), not the other way round.
 */
export function tierProblem(o: { required: Tier; stackTier: Tier | null }): string | null {
  const have: Tier | null = o.stackTier;
  if (have === 't2' || have === o.required) return null;
  if (have === null) return `stack has no seed tier, these tests need ${o.required}: run stack.mjs up --tier ${o.required}`;
  return `stack has tier ${have}, these tests need ${o.required}: run stack.mjs up --tier ${o.required}`;
}

/**
 * The tier this run needs: `E2E_TIER` (set by test:e2e:core / :full:core), else t1 (the core stack).
 * It is not inferred from project names: Playwright's `config.projects` in globalSetup lists every project, not just the --project selection.
 * A value other than t1/t2 is an error.
 */
export function runTier(env: Record<string, string | undefined>): Tier {
  const set = env.E2E_TIER;
  if (set === undefined || set === '') return 't1';
  if (set !== 't1' && set !== 't2') throw new Error(`E2E_TIER must be t1 or t2, got "${set}"`);
  return set;
}

export interface StackFacts {
  stackTier: Tier | null;
  /** The `core` workspace exists: a T1 run signs in to it, and a T2 stack does not carry it. */
  coreWorkspace: boolean;
}

/** The whole tier gate of global-setup: null when the run may go ahead, else the message to fail with. `facts` is read lazily so a skipped check needs no database. */
export async function tierGate(o: {
  env: Record<string, string | undefined>;
  facts: () => Promise<StackFacts>;
}): Promise<string | null> {
  if (o.env.E2E_SKIP_DEMO_CHECK === '1') return null;
  const required = runTier(o.env);
  const f = await o.facts();
  const problem = tierProblem({ required, stackTier: f.stackTier });
  if (problem) return problem;
  if (required === 't1' && !f.coreWorkspace) return 'stack has no `core` workspace, these tests sign in to it: run stack.mjs up --tier t1';
  return null;
}
