// The access cards' render loop over a real react-query QueryClient (structural sharing on, the default notify timing),
// so the order "save commits / refetch lands / React renders" is the library's, not scripted.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { QueryClient, QueryObserver, notifyManager } from "@tanstack/query-core";
import type { StateColumnLockInput } from "@wb/types";
import { createCopyCache } from "./fetch-copy.ts";
import { newestLocks, setLock } from "./locks.ts";
import { createSaveChannel } from "./save-queue.ts";
import { grantOf, nextGrant } from "./workflow-access-form.ts";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
type Grant = { roleKey: string; canStart: boolean; startCondition: unknown; canViewRuns: boolean; canDesign: boolean; canPublish: boolean };
type Lock = { workflowId: string; stateKey: string; columnId: string; level: "read" | "hidden" };
type Access = { grants: Grant[]; stateLocks: Lock[] };

function world() {
  const db: Access = { grants: [{ roleKey: "clerk", canStart: false, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false }], stateLocks: [] };
  const puts: unknown[] = [];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = ["workflowAccess", "w1"];
  const obs = new QueryObserver(qc, { queryKey: key, queryFn: async () => (await tick(3), structuredClone(db)) });
  // as useBaseQuery: the observer's change is batched, and React renders in a microtask after it
  const watch = (render: () => void) => obs.subscribe(notifyManager.batchCalls(() => queueMicrotask(render)));
  return { db, puts, qc, key, obs, watch };
}

describe("[builder-ui] access screens over react-query", () => {
  test("a role card: another admin revokes the right between our save and the reload, the reload returns the same grants: the next PUT keeps it revoked", async () => {
    const w = world();
    const copies = createCopyCache<ReturnType<typeof grantOf>>();
    let server!: ReturnType<typeof grantOf>;
    const channel: ReturnType<typeof createSaveChannel<ReturnType<typeof grantOf>>> = createSaveChannel<ReturnType<typeof grantOf>>(
      async (body) => {
        w.puts.push(body);
        w.db.grants = [{ ...w.db.grants[0]!, ...body }];
        w.db.grants = [{ ...w.db.grants[0]!, canDesign: false }]; // the other admin, before our reload reads
        await w.qc.invalidateQueries({ queryKey: w.key });
      },
      { delayMs: 0, onError: () => channel.discard() },
    );
    const render = () => {
      const r = w.obs.getCurrentResult();
      if (!r.data) return;
      server = copies(r.data.grants, r.dataUpdatedAt, () => grantOf(r.data.grants as never, "clerk"));
      channel.newest(server);
    };
    w.watch(render);
    channel.subscribe(render);
    await tick(20);
    render();
    const before = w.obs.getCurrentResult().data!.grants;
    channel.push(nextGrant(channel, server, "canDesign", true), server);
    render();
    await channel.idle();
    await tick(20);
    assert.equal(w.obs.getCurrentResult().data!.grants, before, "precondition: structural sharing kept the same grants array");
    render();
    assert.equal(channel.newest(server).canDesign, false, "shown: revoked");
    channel.push(nextGrant(channel, server, "canPublish", true), server);
    await channel.idle();
    assert.equal((w.puts.at(-1) as Grant).canDesign, false, "the next PUT does not re-grant the revoked right");
  });

  test("the state locks: another admin removes our lock before the reload, the reload returns the same data: the next edit does not bring it back", async () => {
    const w = world();
    const copies = createCopyCache<Lock[] | null>();
    let serverLocks: Lock[] | null = null;
    const channel: ReturnType<typeof createSaveChannel<StateColumnLockInput[]>> = createSaveChannel<StateColumnLockInput[]>(
      async (list) => {
        w.puts.push(list);
        w.db.stateLocks = list.map((l) => ({ workflowId: "w1", ...l })); // our PUT
        w.db.stateLocks = []; // the other admin removes it again
        await w.qc.invalidateQueries({ queryKey: w.key });
      },
      { delayMs: 0, onError: () => channel.discard() },
    );
    const render = () => {
      const r = w.obs.getCurrentResult();
      serverLocks = copies(r.data, r.dataUpdatedAt, () => (r.data ? [...r.data.stateLocks] : null));
      newestLocks("w1", channel, serverLocks);
    };
    w.watch(render);
    channel.subscribe(render);
    await tick(20);
    render();
    channel.push(setLock(newestLocks("w1", channel, serverLocks), "s1", "c1", "read"), serverLocks);
    render();
    await channel.idle();
    await tick(20);
    render();
    assert.deepEqual(newestLocks("w1", channel, serverLocks), [], "shown: no locks");
    channel.push(setLock(newestLocks("w1", channel, serverLocks), "s1", "c2", "hidden"), serverLocks);
    await channel.idle();
    assert.deepEqual((w.puts.at(-1) as StateColumnLockInput[]).map((l) => l.columnId), ["c2"], "the removed lock is not sent again");
  });

  // There is no component test setup in the builder, so the wiring of the two screens is pinned by its source: a refactor
  // back to a memo on the data alone (the same object after a reload of unchanged data) must fail here.
  test("the role card and the locks section build their server copy per fetch (createCopyCache with dataUpdatedAt)", () => {
    const card = readFileSync(new URL("./workflow-access.tsx", import.meta.url), "utf8");
    const locks = readFileSync(new URL("./state-locks.tsx", import.meta.url), "utf8");
    assert.match(card, /createCopyCache</);
    assert.match(card, /fetchedAt=\{access\.dataUpdatedAt\}/);
    assert.match(card, /copies\(grants, fetchedAt,/);
    assert.match(locks, /createCopyCache</);
    assert.match(locks, /copies\(access\.data, access\.dataUpdatedAt, \(\) => \(access\.data \? \[\.\.\.access\.data\.stateLocks\] : null\)\)/);
    assert.doesNotMatch(card, /useMemo\(\(\) => grantOf/);
  });
});
