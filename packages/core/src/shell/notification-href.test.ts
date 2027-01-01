import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { notificationHref } from "./notification-href.ts";

describe("[platform-admin] notificationHref", () => {
  test("maps /workspaces/<id>/settings/platform-access to the builder route", () => {
    assert.equal(notificationHref("/workspaces/w1/settings/platform-access", "builder"), "/w/w1/settings/platform-access");
    assert.match(notificationHref("/workspaces/w1/settings/platform-access", "ops")!, /^https?:\/\/.+\/w\/w1\/settings\/platform-access$/);
  });
  test("existing mappings are unchanged", () => {
    assert.equal(notificationHref("/w/acme/runs/r1", "ops"), "/acme/r/r1");
    assert.equal(notificationHref("/w/acme/runs/r1", "builder"), "/w/acme/runs/r1");
    assert.equal(notificationHref(null, "builder"), null);
  });
});
