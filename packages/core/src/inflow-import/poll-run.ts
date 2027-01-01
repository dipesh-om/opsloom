// Waits for a run to reach a final status by asking for it again. A check (dry run) answers as soon as it is queued; its counts exist
// only when it has finished. Pure: the request, the clock and "is the person still here" are passed in.
import type { InflowRunDetailDTO, InflowRunStatus } from "@wb/types";

const FINAL: readonly InflowRunStatus[] = ["succeeded", "partial", "failed", "cancelled"];

/** The last answer when `maxMs` ran out, `null` when `current()` turned false (the person cancelled, reset or closed the panel). */
export async function pollRun(
  get: () => Promise<InflowRunDetailDTO>,
  o: { sleep: (ms: number) => Promise<void>; current: () => boolean; everyMs?: number; maxMs?: number },
): Promise<InflowRunDetailDTO | null> {
  const every = o.everyMs ?? 1000;
  const max = o.maxMs ?? 10 * 60_000;
  let waited = 0;
  let failures = 0;
  for (;;) {
    let answer: InflowRunDetailDTO;
    try {
      answer = await get();
      failures = 0;
    } catch (e) {
      // one lost answer must not end a long check that is still running; a run of them does
      if (++failures >= 3) throw e;
      if (!o.current()) return null;
      await o.sleep(every);
      waited += every;
      continue;
    }
    if (!o.current()) return null;
    if (FINAL.includes(answer.run.status) || waited >= max) return answer;
    await o.sleep(every);
    waited += every;
    if (!o.current()) return null;
  }
}
