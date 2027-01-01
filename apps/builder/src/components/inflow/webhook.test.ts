import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createSecretHolder, webhookUrlFor } from "./webhook.ts";

describe("[builder-ui] inflow webhook url", () => {
  test("built from the trusted API base and the sync id", () => {
    assert.equal(webhookUrlFor("https://api.example.com", "0198a1b2"), "https://api.example.com/v1/inflow/webhooks/0198a1b2");
  });
  test("trailing slashes on the base are dropped", () => assert.equal(webhookUrlFor("http://h:1//", "s"), "http://h:1/v1/inflow/webhooks/s"));
  test("the id is encoded so it cannot change the path", () => assert.equal(webhookUrlFor("http://h", "a/../b?x=1"), "http://h/v1/inflow/webhooks/a%2F..%2Fb%3Fx%3D1"));
  test("no base means no url", () => {
    assert.equal(webhookUrlFor(undefined, "s"), null);
    assert.equal(webhookUrlFor("", "s"), null);
  });
});

describe("[builder-ui] webhook secret holder", () => {
  test("a secret set with the current ticket is readable until cleared", () => {
    const h = createSecretHolder();
    const t = h.begin();
    assert.equal(h.set(t, "s3cret"), true);
    assert.equal(h.get(), "s3cret");
    h.clear();
    assert.equal(h.get(), null);
  });
  test("an answer that started before a clear is dropped", () => {
    const h = createSecretHolder();
    const t = h.begin();
    h.clear();
    assert.equal(h.set(t, "late"), false);
    assert.equal(h.get(), null);
  });
  test("an older answer never replaces a newer one", () => {
    const h = createSecretHolder();
    const t1 = h.begin();
    const t2 = h.begin();
    assert.equal(h.set(t2, "new"), true);
    assert.equal(h.set(t1, "old"), false);
    assert.equal(h.get(), "new");
  });
  test("the secret is not reachable through enumeration or JSON", () => {
    const h = createSecretHolder();
    h.set(h.begin(), "s3cret");
    assert.equal(JSON.stringify(h).includes("s3cret"), false);
    assert.equal((Object.values(h) as unknown[]).some((v) => v === "s3cret"), false);
  });
  test("subscribers hear about changes, and a cleared holder tells them once", () => {
    const h = createSecretHolder();
    let n = 0;
    const off = h.subscribe(() => n++);
    h.set(h.begin(), "a");
    h.clear();
    h.clear();
    off();
    h.set(h.begin(), "b");
    assert.equal(n, 2);
  });
});
