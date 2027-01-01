import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { createInvalidationQueue } from "./invalidation-queue.ts";

// Fake setTimeout only: setImmediate stays real, so `settle` lets the promise chains of a round run without wall-clock waits.
beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
afterEach(() => mock.timers.reset());
const settle = () => new Promise<void>((r) => setImmediate(r));
const advance = async (ms: number) => {
  mock.timers.tick(ms);
  await settle();
};

test("events within the window become one round, keys deduplicated; nothing runs before the window ends", async () => {
  const rounds: string[][] = [];
  const q = createInvalidationQueue<string>(async (k) => void rounds.push(k), 20, (k) => k);
  q.push(["a", "b"]);
  await advance(10);
  q.push(["b", "c"]);
  await advance(9);
  assert.deepEqual(rounds, [], "still inside the window");
  await advance(1);
  assert.deepEqual(rounds, [["a", "b", "c"]]);
});

test("a round waits for the previous one; nothing pushed meanwhile is lost", async () => {
  const rounds: string[][] = [];
  let release!: () => void;
  const q = createInvalidationQueue<string>((k) => { rounds.push(k); return rounds.length === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve(); }, 10, (k) => k);
  q.push(["a"]);
  await advance(10); // round 1 started and is still running
  q.push(["b"]);
  q.push(["c"]);
  await advance(100);
  assert.deepEqual(rounds, [["a"]], "no second round while the first runs");
  release();
  await settle();
  assert.deepEqual(rounds, [["a"]], "the next round still waits its window");
  await advance(10);
  assert.deepEqual(rounds, [["a"], ["b", "c"]]);
});

test("a failed round does not block the next one; stop drops what waits", async () => {
  const rounds: string[][] = [];
  const q = createInvalidationQueue<string>(async (k) => { rounds.push(k); if (k[0] === "x") throw new Error("boom"); }, 10, (k) => k);
  q.push(["x"]);
  await advance(10);
  q.push(["y"]);
  await advance(10);
  assert.deepEqual(rounds, [["x"], ["y"]]);
  q.push(["z"]);
  q.stop();
  await advance(100);
  assert.deepEqual(rounds, [["x"], ["y"]]);
  q.push(["w"]);
  await advance(10);
  assert.deepEqual(rounds, [["x"], ["y"], ["w"]], "usable again after stop (React runs effects twice in dev)");
});
