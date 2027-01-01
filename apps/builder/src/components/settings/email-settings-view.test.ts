import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError, type EmailSettings } from "@wb/types";
import { draftOf, failureOf, firstInvalid, isUnsaved, lastTestLabel, putBodyOf, sourceLabel, validate } from "./email-settings-view.ts";

const stored: EmailSettings = {
  configured: true, source: "workspace", host: "smtp.acme.example", port: 587, security: "starttls", username: "AK•••", from: "ops@acme.example",
  hasPassword: true, revision: 3, updatedAt: "2026-10-01T00:00:00Z", updatedBy: "u1", lastTest: null,
};
const none: EmailSettings = { ...stored, configured: false, source: "none", host: null, port: null, security: null, username: null, from: null, hasPassword: false, revision: null };

describe("[builder-ui] email settings form (A7)", () => {
  test("a draft starts from the stored relay, with no username or password text (both write-only)", () => {
    const d = draftOf(stored);
    assert.deepEqual([d.host, d.port, d.security, d.from, d.username, d.password], ["smtp.acme.example", "587", "starttls", "ops@acme.example", "", ""]);
    assert.equal(draftOf(none).security, "tls");
    assert.equal(draftOf(none).port, "465");
  });

  test("an untouched draft sends neither username nor password (the server keeps them)", () => {
    assert.deepEqual(putBodyOf(draftOf(stored)), { host: "smtp.acme.example", port: 587, security: "starttls", from: "ops@acme.example" });
    assert.equal(isUnsaved(stored, draftOf(stored)), false);
  });

  test("typed username and password are sent; trimmed host and from", () => {
    const d = { ...draftOf(stored), host: " smtp2.acme.example ", username: "bob", password: "s3cret", from: " a@acme.example " };
    assert.deepEqual(putBodyOf(d), { host: "smtp2.acme.example", port: 587, security: "starttls", from: "a@acme.example", username: "bob", password: "s3cret" });
    assert.equal(isUnsaved(stored, d), true);
  });

  test("clearing the username or the password is explicit", () => {
    const d = { ...draftOf(stored), clearUsername: true, clearPassword: true };
    const body = putBodyOf(d);
    assert.equal(body.username, null);
    assert.equal(body.password, null);
  });

  test("changing the host, port or security with a stored password needs a new one, and says so before sending", () => {
    for (const patch of [{ host: "other.example" }, { port: "2525" }, { security: "tls" as const }]) {
      assert.equal(validate(stored, { ...draftOf(stored), ...patch }).password, "Enter the password again: the connection changed.");
    }
    assert.equal(validate(stored, { ...draftOf(stored), host: "other.example", password: "x" }).password, undefined);
    assert.equal(validate(stored, { ...draftOf(stored), host: "other.example", clearPassword: true }).password, undefined);
  });

  test("changing the username also needs the password again", () => {
    assert.ok(validate(stored, { ...draftOf(stored), username: "new" }).password);
  });

  test("required fields, port and sender shape", () => {
    const e = validate(none, { ...draftOf(none), host: "", from: "nope", port: "99" });
    assert.ok(e.host && e.from && e.port);
    assert.deepEqual(validate(none, { ...draftOf(none), host: "smtp.x.example", from: "a@x.example" }), {});
  });

  test("a host that differs only in case is the same host; limits and control characters are caught before sending", () => {
    assert.equal(isUnsaved(stored, { ...draftOf(stored), host: "SMTP.Acme.Example" }), false);
    assert.equal(validate(stored, { ...draftOf(stored), host: "SMTP.Acme.Example" }).password, undefined);
    assert.ok(validate(stored, { ...draftOf(stored), password: "a\nb" }).password);
    assert.ok(validate(stored, { ...draftOf(stored), username: "a\tb" }).username);
    assert.ok(validate(stored, { ...draftOf(stored), host: "a".repeat(254) }).host);
  });

  test("labels: source and last test, never the transport's own text", () => {
    assert.match(sourceLabel("deployment"), /platform/i);
    assert.match(sourceLabel("none"), /cannot|can't|no email/i);
    assert.equal(lastTestLabel(null), "Not tested yet");
    assert.equal(lastTestLabel({ at: "x", ok: true, errorClass: "ok" }), "Last test succeeded");
    assert.match(lastTestLabel({ at: "x", ok: false, errorClass: "auth_failed" }), /sign in|credentials/i);
    assert.match(lastTestLabel({ at: "x", ok: false, errorClass: "unreachable" }), /reach/i);
    assert.match(lastTestLabel({ at: "x", ok: false, errorClass: "rejected" }), /reject/i);
  });

  test("a 422 shows the server's own text on the field it names, whatever the reason", () => {
    const e = new PlatformHttpError(422, "validation_failed", "The From address is not valid", { field: "from" });
    assert.deepEqual(failureOf(e), { field: "from", message: "The From address is not valid" });
    const brand = new PlatformHttpError(422, "validation_failed", "This From address belongs to the platform: use your own domain and name", { field: "from" });
    assert.match(failureOf(brand).message, /belongs to the platform/);
    assert.equal(failureOf(new PlatformHttpError(422, "validation_failed", "x\u0007y", { field: "host" })).message, "xy");
  });

  test("a zod 422 names its field from the issue path (port, username, ...)", () => {
    const e = new PlatformHttpError(422, "validation_failed", "bad", { issues: [{ path: "port", message: "Invalid input" }] });
    assert.deepEqual(failureOf(e), { field: "port", message: "Port: Invalid input" });
    assert.equal(failureOf(new PlatformHttpError(422, "validation_failed", "bad", { issues: [{ path: "username", message: "Too small" }] })).field, "username");
  });

  test("429 says how long to wait; 403 locks the form", () => {
    const wait = failureOf(new PlatformHttpError(429, "rate_limited", "x", { retryAfterSeconds: 12.2 }));
    assert.equal(wait.message, "Too many changes in a short time. Try again in 13 s.");
    assert.equal(wait.field, undefined);
    assert.equal(failureOf(new PlatformHttpError(429, "rate_limited", "x")).message, "Too many changes in a short time. Try again in a moment.");
    const denied = failureOf(new PlatformHttpError(403, "missing_permission", "x"));
    assert.equal(denied.locked, true);
    assert.match(denied.message, /no longer/i);
    assert.equal(failureOf(new PlatformHttpError(500, "internal", "x")).locked, undefined);
  });

  test("focus goes to the first invalid control in page order", () => {
    assert.equal(firstInvalid({ from: "x", host: "y" }), "host");
    assert.equal(firstInvalid({ password: "x", username: "y" }), "username");
    assert.equal(firstInvalid({}), null);
  });
});
