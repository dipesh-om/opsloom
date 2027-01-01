import pg from 'pg';
import { assertStackReady } from './ready.ts';
import { initRunId, removeStaleFixtures } from './cleanup.ts';
import { warmBuilder } from './warm-browser.ts';
import { runTier, tierGate, type StackFacts, type Tier } from './tier.ts';

/** What the stack says about its seed: `wb_stack.snapshot` (stack.mjs up --tier) and the `core` workspace. */
async function readStackFacts(): Promise<StackFacts> {
  const client = new pg.Client({
    connectionString:
      process.env.DATABASE_URL_ADMIN ??
      process.env.DATABASE_URL_DIRECT ??
      process.env.DATABASE_URL, // .env.stack (scripts/stack.mjs up); load it with `node --env-file .env.stack`
  });
  await client.connect();
  try {
    const core = await client.query(`select 1 from public.workspaces where slug = 'core'`);
    // wb_stack.snapshot is missing on a stack that was not restored from a snapshot; any other error is real
    const snap = await client.query(`select tier from wb_stack.snapshot order by restored_at desc limit 1`).catch((e: { code?: string }) => {
      if (e.code === '42P01' || e.code === '3F000') return { rows: [] as { tier: string }[] };
      throw e;
    });
    const t = snap.rows[0]?.tier;
    return { stackTier: t === 't1' || t === 't2' ? (t as Tier) : null, coreWorkspace: core.rows.length > 0 };
  } finally {
    await client.end();
  }
}

/** Fails fast, naming what is missing, instead of letting hundreds of tests time out one by one. */
export default async function globalSetup(): Promise<void> {
  await assertStackReady();
  // E2E_SKIP_DEMO_CHECK=1: for projects that build their own fixtures (the rules console scenarios) on a stack without a seed tier.
  const problem = await tierGate({
    env: process.env,
    facts: () =>
      readStackFacts().catch((e: Error) => {
        throw new Error(
          `Cannot check the stack's seed tier (run scripts/stack.mjs up and load .env.stack, or set DATABASE_URL_ADMIN): ${e.message}`,
        );
      }),
  });
  if (problem) throw new Error(problem);
  // One tier for the run: workers start after this and inherit it, so the tenant (support/tenant.ts) cannot disagree with the gate.
  const tier = runTier(process.env);
  // support/api.ts fixed WORKSPACE when it was imported; runTier reads the same env, so the tenant and the gate cannot disagree.
  process.env.E2E_TIER = tier; // workers inherit it
  initRunId(); // a fresh WB_E2E_RUN_ID before the workers start
  await removeStaleFixtures();
  if (process.env.E2E_WARM === '1') await warmBuilder(tier);
}
