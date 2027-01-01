import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isWaitingOnMe, waitingHref, withWaiting, withoutWaiting } from "./waiting-filter.ts";

describe("[ops-ui] waiting-on-me filter in the URL", () => {
  test("the badge link is the table with ?waiting=me", () => {
    assert.equal(waitingHref("/acme/t/abc"), "/acme/t/abc?waiting=me");
  });
  test("it is on only for waiting=me", () => {
    assert.equal(isWaitingOnMe(new URLSearchParams("waiting=me")), true);
    assert.equal(isWaitingOnMe(new URLSearchParams("waiting=1")), false);
    assert.equal(isWaitingOnMe(new URLSearchParams("")), false);
  });
  test("clearing removes only that param and keeps the view's own (f, s, q, v)", () => {
    assert.equal(withoutWaiting("?f=abc&waiting=me&s=x").toString(), "f=abc&s=x");
    assert.equal(withoutWaiting("?waiting=me").toString(), "");
  });
  test("turning it on keeps the rest", () => {
    assert.equal(withWaiting("?f=abc").toString(), "f=abc&waiting=me");
    assert.equal(withWaiting("?waiting=me").toString(), "waiting=me");
  });
});
