import { Logger } from '@nestjs/common';

/**
 * Work a transaction-composable helper hands back instead of running it: it must happen once, after the caller's own
 * transaction COMMITTED (and never when it rolled back or a `withDdl` retry re-ran the body).
 * This is not `db/after-commit.ts` (`afterCommit` / `runAfterCommit`): that registers hooks on a `DbService` transaction, which runs
 * them itself; this is returned to a caller that owns the transaction and runs it after its own commit. The duplication is deliberate.
 */
export type PostCommit = { name: string; run(): Promise<void> };

const logger = new Logger('PostCommit');

/**
 * Runs the list in order, after the commit. Never throws: a failing entry is logged and recorded, and the rest still run.
 * The returned `error` is the error's code or name only (never its message, which may carry values); the log line keeps a
 * clipped message for the operator.
 */
export async function runPostCommit(list: PostCommit[]): Promise<{ name: string; ok: boolean; error?: string }[]> {
  const out: { name: string; ok: boolean; error?: string }[] = [];
  for (const p of list) {
    try {
      await p.run();
      out.push({ name: p.name, ok: true });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      const error = typeof code === 'string' ? code : err instanceof Error ? err.name : 'error';
      const text = (err instanceof Error ? err.message || err.name : String(err)).slice(0, 200);
      logger.warn(`post-commit work "${p.name}" failed (${error}): ${text}`);
      out.push({ name: p.name, ok: false, error });
    }
  }
  return out;
}
