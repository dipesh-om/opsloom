import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { needsHostConfirm, saveToast, secretClearReason } from "./host-change.ts";

describe("[builder-ui] connector host change", () => {
  test("asks when the origin changes and a secret is set", () => assert.equal(needsHostConfirm("https://a.test/v1", "https://b.test/v1", true), true));
  test("path-only change does not ask", () => assert.equal(needsHostConfirm("https://a.test/v1", "https://a.test/v2", true), false));
  test("no secret never asks", () => assert.equal(needsHostConfirm("https://a.test", "https://b.test", false), false));
  test("scheme and port changes are origin changes", () => {
    assert.equal(needsHostConfirm("https://a.test", "http://a.test", true), true);
    assert.equal(needsHostConfirm("https://a.test", "https://a.test:8443", true), true);
  });
  test("case, default port and trailing slash are not changes", () => {
    assert.equal(needsHostConfirm("https://A.test/v1/", "https://a.test:443/v1", true), false);
    assert.equal(needsHostConfirm(" http://127.0.0.1:3004 ", "http://127.0.0.1:3004/", true), false);
  });
  test("a userinfo or lookalike host is a different origin", () => {
    assert.equal(needsHostConfirm("https://a.test", "https://a.test@evil.test", true), true);
    assert.equal(needsHostConfirm("https://a.test", "https://a.test.evil.test", true), true);
  });
  test("an invalid URL on either side counts as a change when a secret is set", () => {
    assert.equal(needsHostConfirm("https://a.test", "not a url", true), true);
    assert.equal(needsHostConfirm("not a url", "https://a.test", true), true);
    assert.equal(needsHostConfirm("", "", true), true);
    assert.equal(needsHostConfirm("not a url", "still not", false), false);
  });
  test("non-http schemes never compare equal through an opaque origin", () => {
    assert.equal(needsHostConfirm("data:text/plain,a", "data:text/plain,b", true), true);
    assert.equal(needsHostConfirm("https://a.test", "javascript:alert(1)", true), true);
  });
});

describe("[builder-ui] secret clear reason", () => {
  const url = "https://a.test/v1";
  test("no secret never asks", () => assert.equal(secretClearReason(url, { baseUrl: "https://b.test", authType: "bearer" }, false), null));
  test("host change is host", () => assert.equal(secretClearReason(url, { baseUrl: "https://b.test" }, true), "host"));
  test("host and auth together report host", () => assert.equal(secretClearReason(url, { baseUrl: "https://b.test", authType: "basic" }, true), "host"));
  test("authType change is auth", () => assert.equal(secretClearReason(url, { authType: "bearer" }, true), "auth"));
  test("authConfig change alone is auth", () => assert.equal(secretClearReason(url, { authConfig: { header: "X-Other" } }, true), "auth"));
  test("path-only change with an unrelated patch does not ask", () => {
    assert.equal(secretClearReason(url, { baseUrl: "https://a.test/v2" }, true), null);
    assert.equal(secretClearReason(url, {}, true), null);
  });
  test("path-only host plus auth change is auth", () => assert.equal(secretClearReason(url, { baseUrl: "https://a.test/v2", authType: "none" }, true), "auth"));
});

describe("[builder-ui] save toast", () => {
  test("host reason names the host", () => assert.match(saveToast("host", true, false).text, /because the host changed/));
  test("auth reason names the authentication", () => assert.match(saveToast("auth", true, false).text, /because the authentication changed/));
  test("cleared without a confirmed reason is the generic warning", () => assert.deepEqual(saveToast(null, true, false), { level: "warning", text: "Saved. The secret was cleared. Set it again." }));
  test("secret kept or none is plain success", () => {
    assert.deepEqual(saveToast("host", true, true), { level: "success", text: "Connector saved" });
    assert.deepEqual(saveToast(null, false, false), { level: "success", text: "Connector saved" });
  });
});
