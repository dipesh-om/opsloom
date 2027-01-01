import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { busyDelayMs, isBusyError, withBusyRetry } from "./busy.ts";

const busy = (retryAfterSeconds?: unknown) => new PlatformHttpError(429, "rate_limited", "Too many requests", retryAfterSeconds === undefined ? undefined : { retryAfterSeconds });

describe("[builder-ui] workspace read busy retry", () => {
  test("a 429 is retried once after its Retry-After, then the result is returned", async () => {
    const slept: number[] = [];
    let calls = 0;
    const out = await withBusyRetry(async () => {
      if (++calls === 1) throw busy(2);
      return "ok";
    }, async (ms) => void slept.push(ms));
    assert.equal(out, "ok");
    assert.equal(calls, 2);
    assert.deepEqual(slept, [2000]);
  });

  test("a second 429 is thrown (no loop), for the page to show its busy state", async () => {
    let calls = 0;
    await assert.rejects(
      withBusyRetry(async () => {
        calls++;
        throw busy(1);
      }, async () => {}),
      (e) => isBusyError(e),
    );
    assert.equal(calls, 2);
  });

  test("other errors are not retried", async () => {
    let calls = 0;
    await assert.rejects(
      withBusyRetry(async () => {
        calls++;
        throw new PlatformHttpError(500, "internal", "boom");
      }, async () => {}),
    );
    assert.equal(calls, 1);
    assert.equal(isBusyError(new PlatformHttpError(404, "not_found", "x")), false);
    assert.equal(isBusyError(new Error("429")), false);
  });

  test("the wait is Retry-After, at least 250 ms and at most 3 s; 1 s when the server gave none", () => {
    assert.equal(busyDelayMs(busy(0)), 250);
    assert.equal(busyDelayMs(busy(2)), 2000);
    assert.equal(busyDelayMs(busy(60)), 3000);
    assert.equal(busyDelayMs(busy()), 1000);
    assert.equal(busyDelayMs(busy("soon")), 1000);
  });
});
