import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { InflowConnectionInputSchema, PlatformHttpError, type ConnectionTestResult, type InflowConnection, type InflowConnectorManifest, type TypeSchema } from "@wb/types";
import {
  configFields,
  configHelp,
  draftDirty,
  draftFromConnection,
  emptyDraft,
  inUseText,
  inputFromDraft,
  isLoopbackHost,
  needsSecret,
  oauthLanding,
  oauthProviderFor,
  oauthReasonText,
  patchOf,
  refusalFields,
  safeOauthUrl,
  secretErrorText,
  secretWillClear,
  stripOauthParams,
  testView,
  usesOauth,
  withConnector,
} from "./config-form.ts";

const REST: TypeSchema = {
  type: "object",
  "x-wb-type": "object",
  required: ["baseUrl", "auth"],
  properties: {
    baseUrl: { type: "string", "x-wb-type": "url", format: "uri", title: "Base URL", description: "Where the API lives" },
    auth: { type: "string", "x-wb-type": "select", enum: ["none", "bearer"], "x-wb-options": ["none", "bearer"], title: "Authentication" },
    pageSize: { type: "number", "x-wb-type": "number" },
    verbose: { type: "boolean", "x-wb-type": "boolean" },
    note: { type: "string", "x-wb-type": "text" },
  },
  additionalProperties: false,
};

const manifest = (auth: InflowConnectorManifest["auth"], key: InflowConnectorManifest["key"] = "rest"): InflowConnectorManifest => ({
  key,
  name: key,
  version: 1,
  auth,
  configSchema: REST,
  streams: [],
});

const conn = (config: Record<string, unknown>, extra: Partial<InflowConnection> = {}): InflowConnection => ({
  id: "c1",
  workspaceId: "w1",
  connectorKey: "rest",
  name: "Feed",
  config,
  hasSecret: false,
  oauth: null,
  status: "untested",
  lastTestedAt: null,
  ...extra,
});

describe("[builder-ui] connection config form", () => {
  test("fields from the manifest config schema", () =>
    assert.deepEqual(
      configFields({
        type: "object",
        "x-wb-type": "object",
        required: ["baseUrl"],
        properties: { baseUrl: { type: "string", "x-wb-type": "url", format: "uri", title: "Base URL" }, pageSize: { type: "number", "x-wb-type": "number" } },
      }),
      [
        { key: "baseUrl", label: "Base URL", kind: "url", required: true },
        { key: "pageSize", label: "pageSize", kind: "number", required: false },
      ],
    ));

  test("kinds: text, url, number, boolean, select with options; property order kept", () => {
    assert.deepEqual(configFields(REST), [
      { key: "baseUrl", label: "Base URL", kind: "url", required: true },
      { key: "auth", label: "Authentication", kind: "select", required: true, options: ["none", "bearer"] },
      { key: "pageSize", label: "pageSize", kind: "number", required: false },
      { key: "verbose", label: "verbose", kind: "boolean", required: false },
      { key: "note", label: "note", kind: "text", required: false },
    ]);
  });

  test("select options fall back to enum strings; other types and no properties", () => {
    const f = configFields({ type: "object", "x-wb-type": "object", properties: { region: { type: "string", "x-wb-type": "text", enum: ["eu", "us", 3] } } });
    assert.deepEqual(f, [{ key: "region", label: "region", kind: "select", required: false, options: ["eu", "us"] }]);
    assert.deepEqual(configFields({ type: "object", "x-wb-type": "object", properties: {}, additionalProperties: false }), []);
    assert.deepEqual(configFields({ type: "string", "x-wb-type": "text" }), []);
    // an integer JSON type without an x-wb-type of number is still numeric
    assert.equal(configFields({ type: "object", "x-wb-type": "object", properties: { n: { type: ["number", "null"], "x-wb-type": "currency" } } })[0]?.kind, "number");
  });

  test("hostile property names and titles do not throw", () => {
    const schema = JSON.parse('{"type":"object","x-wb-type":"object","properties":{"__proto__":{"type":"string","x-wb-type":"text"},"constructor":{"type":"string","x-wb-type":"text","title":""}}}') as TypeSchema;
    assert.doesNotThrow(() => configFields(schema));
    assert.deepEqual(configFields(schema).map((f) => f.key), ["__proto__", "constructor"]);
  });

  test("help text comes from descriptions", () => assert.deepEqual(configHelp(REST), { baseUrl: "Where the API lives" }));

  test("needsSecret and usesOauth follow the manifest auth kinds", () => {
    assert.equal(needsSecret(manifest([])), false);
    assert.equal(needsSecret(manifest(["none"])), false);
    assert.equal(needsSecret(manifest(["none", "bearer"])), true);
    assert.equal(needsSecret(manifest(["api_key"], "rest")), true);
    assert.equal(needsSecret(manifest(["oauth2_authorization_code"], "google_sheets")), false);
    assert.equal(usesOauth(manifest(["oauth2_authorization_code"], "google_sheets")), true);
    assert.equal(usesOauth(manifest(["bearer"])), false);
  });

  test("OAuth provider names for the start endpoint", () => {
    assert.equal(oauthProviderFor("google_sheets"), "google");
    assert.equal(oauthProviderFor("hubspot"), "hubspot");
    assert.equal(oauthProviderFor("rest"), null);
    assert.equal(oauthProviderFor("../x"), null);
  });
});

describe("[builder-ui] connection draft to input", () => {
  const fields = configFields(REST);

  test("coerces types, drops empty optionals and parses against the frozen schema", () => {
    const d = { ...emptyDraft("rest", fields), name: "  Feed  " };
    d.values = { baseUrl: "https://api.example.com", auth: "bearer", pageSize: "50", verbose: true, note: "" };
    const r = inputFromDraft(d, fields, REST);
    assert.ok(r.ok);
    assert.deepEqual(r.input, { connectorKey: "rest", name: "Feed", config: { baseUrl: "https://api.example.com", auth: "bearer", pageSize: 50, verbose: true } });
    assert.ok(InflowConnectionInputSchema.safeParse(r.input).success);
  });

  test("required, number and select problems are reported per field", () => {
    const d = { ...emptyDraft("rest", fields), name: "" };
    d.values = { baseUrl: "", auth: "", pageSize: "abc", verbose: false, note: "" };
    const r = inputFromDraft(d, fields, REST);
    assert.ok(!r.ok);
    assert.equal(r.errors.name, "Give the connection a name");
    assert.equal(r.errors.baseUrl, "Required");
    assert.equal(r.errors.auth, "Required");
    assert.equal(r.errors.pageSize, "Enter a number");
  });

  test("the schema check catches a bad URL and never throws on odd numbers", () => {
    const d = { ...emptyDraft("rest", fields), name: "n" };
    d.values = { baseUrl: "not a url", auth: "none", pageSize: "1e999", verbose: false, note: "" };
    const r = inputFromDraft(d, fields, REST);
    assert.ok(!r.ok);
    assert.equal(r.errors.baseUrl, "Invalid URL");
    assert.equal(r.errors.pageSize, "Enter a number");
  });

  test("config keys the form does not show are kept when editing", () => {
    const c = conn({ baseUrl: "https://a.example", auth: "none", legacy: 1 });
    const d = draftFromConnection(c, fields);
    const r = inputFromDraft(d, fields, { ...REST, additionalProperties: undefined });
    assert.ok(r.ok);
    assert.deepEqual(r.input.config, { baseUrl: "https://a.example", auth: "none", legacy: 1 });
  });

  test("an unticked boolean is left out, unless the saved config had it (an explicit false is kept)", () => {
    const d = { ...emptyDraft("rest", fields), name: "n" };
    d.values = { baseUrl: "https://a.example", auth: "none", pageSize: "", verbose: false, note: "" };
    const off = inputFromDraft(d, fields, REST);
    assert.ok(off.ok);
    assert.deepEqual(off.input.config, { baseUrl: "https://a.example", auth: "none" });
    const saved = draftFromConnection(conn({ baseUrl: "https://a.example", auth: "none", verbose: false }), fields);
    const on = inputFromDraft(saved, fields, REST);
    assert.ok(on.ok);
    assert.deepEqual(on.input.config, { baseUrl: "https://a.example", auth: "none", verbose: false });
    assert.equal(patchOf(conn({ baseUrl: "https://a.example", auth: "none", verbose: false }), on.input), null);
  });

  test("a new draft starts a required select on its first option", () => {
    assert.equal(emptyDraft("rest", fields).values.auth, "none");
    assert.equal(emptyDraft("rest", fields).values.baseUrl, "");
  });

  test("draftFromConnection renders every value as text or boolean", () => {
    const d = draftFromConnection(conn({ baseUrl: "https://a.example", auth: "none", pageSize: 7, verbose: true }), fields);
    assert.deepEqual(d.values, { baseUrl: "https://a.example", auth: "none", pageSize: "7", verbose: true, note: "" });
    assert.equal(d.name, "Feed");
    assert.equal(d.connectorKey, "rest");
  });

  test("switching connector resets the values but keeps the name", () => {
    const d = { ...emptyDraft("rest", fields), name: "Mine" };
    d.values.baseUrl = "x";
    const next = withConnector(d, "stripe", []);
    assert.equal(next.connectorKey, "stripe");
    assert.equal(next.name, "Mine");
    assert.deepEqual(next.values, {});
  });

  test("dirty compares against the saved connection", () => {
    const c = conn({ baseUrl: "https://a.example", auth: "none" });
    const d = draftFromConnection(c, fields);
    assert.equal(draftDirty(d, draftFromConnection(c, fields)), false);
    assert.equal(draftDirty({ ...d, name: "Other" }, draftFromConnection(c, fields)), true);
    assert.equal(draftDirty({ ...d, values: { ...d.values, note: "hi" } }, draftFromConnection(c, fields)), true);
  });

  test("a PATCH carries only what changed; nothing changed is null", () => {
    const c = conn({ baseUrl: "https://a.example", auth: "none" });
    const same = inputFromDraft(draftFromConnection(c, fields), fields, REST);
    assert.ok(same.ok);
    assert.equal(patchOf(c, same.input), null);
    assert.deepEqual(patchOf(c, { ...same.input, name: "Renamed" }), { name: "Renamed" });
    assert.deepEqual(patchOf(c, { ...same.input, config: { ...same.input.config, auth: "bearer" } }), { config: { baseUrl: "https://a.example", auth: "bearer" } });
    // key order never counts as a change
    assert.equal(patchOf(conn({ a: 1, b: 2 }), { connectorKey: "rest", name: "Feed", config: { b: 2, a: 1 } }), null);
  });

  test("a new base URL origin clears the stored secret (server rule), a path change does not", () => {
    const c = conn({ baseUrl: "https://a.example/v1", auth: "none" }, { hasSecret: true });
    assert.equal(secretWillClear(c, { baseUrl: "https://b.example/v1", auth: "none" }), true);
    assert.equal(secretWillClear(c, { baseUrl: "https://a.example/v2", auth: "none" }), false);
    assert.equal(secretWillClear(conn({ baseUrl: "https://a.example" }), { baseUrl: "https://b.example" }), false);
    assert.equal(secretWillClear({ ...c, config: { baseUrl: "https://a.example", auth: "oauth2_client_credentials", tokenUrl: "https://t.example/x" } }, { baseUrl: "https://a.example", auth: "oauth2_client_credentials", tokenUrl: "https://u.example/x" }), true);
  });
});

describe("[builder-ui] connection refusals and results", () => {
  const fields = configFields(REST);
  const err = (code: string, details?: unknown, status = 422) => new PlatformHttpError(status, code as never, "raw server text", details);

  test("invalid_config issues land on the named field", () => {
    const e = err("invalid_config", { issues: [{ path: "baseUrl", expected: "url", message: "Invalid URL" }, { path: "nope", expected: "text", message: "Unknown field" }, { path: "", expected: "object", message: "Expected object" }] });
    const r = refusalFields(e, fields);
    assert.deepEqual(r.fields, { baseUrl: "Invalid URL" });
    assert.deepEqual(r.general, ["nope: Unknown field", "Expected object"]);
  });

  test("a refusal without details has only the title and never shows the server message", () => {
    const r = refusalFields(err("invalid_config"), fields);
    assert.deepEqual(r.fields, {});
    assert.equal(r.title, "The configuration is invalid");
    assert.ok(!JSON.stringify(r).includes("raw server text"));
    assert.equal(refusalFields(new Error("boom with secret"), fields).title, "Something went wrong");
  });

  test("duplicate_key from a create is shown on the name", () => {
    assert.deepEqual(refusalFields(err("duplicate_key", undefined, 409), fields).fields, { name: "That key is already taken" });
  });

  test("secret errors show a fixed text, never the server message", () => {
    assert.match(secretErrorText(err("invalid_config", { pattern: "^sk_" })), /doesn't look right/);
    assert.equal(secretErrorText(err("missing_permission", { permission: "manage_inflow" }, 403)), "You don't have permission to do that");
    assert.equal(secretErrorText(new Error("sk_live_abcd")), "Something went wrong");
    assert.ok(!secretErrorText(err("invalid_config", { secret: "sk_live_abcd" })).includes("sk_live"));
  });

  test("connection_in_use names the count of syncs, capped and tolerant of garbage", () => {
    assert.equal(inUseText(err("connection_in_use", { syncIds: ["a", "b"] }, 409)), "This connection is still used by 2 syncs. Delete or repoint them first.");
    assert.equal(inUseText(err("connection_in_use", { syncIds: ["a"] }, 409)), "This connection is still used by 1 sync. Delete or repoint it first.");
    assert.equal(inUseText(err("connection_in_use", { syncIds: "x" }, 409)), "This connection is still used by a sync");
    assert.equal(inUseText(err("connection_in_use", undefined, 409)), "This connection is still used by a sync");
    assert.equal(inUseText(err("forbidden", undefined, 403)), "You don't have access to do that");
  });

  test("test result becomes a badge with a capped text message", () => {
    const ok: ConnectionTestResult = { ok: true, status: 200, message: "Connected (HTTP 200)", sampleCount: null, durationMs: 12 };
    assert.deepEqual(testView(ok), { tone: "ok", label: "Connection works", message: "Connected (HTTP 200)", detail: "HTTP 200 · 12 ms" });
    const bad = testView({ ok: false, status: null, message: "x".repeat(1000), sampleCount: 3, durationMs: 5 });
    assert.equal(bad.tone, "error");
    assert.equal(bad.label, "Connection failed");
    assert.ok(bad.message.length <= 301);
    assert.equal(bad.detail, "3 sample records · 5 ms");
    assert.equal(testView({ ok: false, status: 401, message: "a\u0000b‮c", sampleCount: null, durationMs: 1 }).message, "abc");
  });
});

describe("[builder-ui] oauth landing", () => {
  test("OAuth landing", () => {
    assert.deepEqual(oauthLanding(new URLSearchParams("oauth=connected&connection=c1")), { status: "connected", connectionId: "c1" });
    assert.equal(oauthLanding(new URLSearchParams("oauth=error&reason=denied"))?.status, "error");
    assert.equal(oauthLanding(new URLSearchParams("")), null);
  });

  test("error reason is text only, capped and never empty", () => {
    assert.deepEqual(oauthLanding(new URLSearchParams("oauth=error&reason=invalid_state")), { status: "error", reason: "invalid_state" });
    assert.deepEqual(oauthLanding(new URLSearchParams("oauth=error")), { status: "error", reason: "unknown" });
    const long = oauthLanding(new URLSearchParams({ oauth: "error", reason: "<img src=x onerror=alert(1)>".repeat(20) }));
    assert.equal(long?.status, "error");
    assert.ok(long?.status === "error" && long.reason.length <= 80);
    const ctl = oauthLanding(new URLSearchParams({ oauth: "error", reason: "a\u0000\n‮b" }));
    assert.deepEqual(ctl, { status: "error", reason: "ab" });
  });

  test("garbled or hostile params never throw and are ignored", () => {
    for (const s of ["oauth=connected", "oauth=connected&connection=", "oauth=connected&connection=" + "a".repeat(200), "oauth=connected&connection=../../x", "oauth=maybe", "oauth=", "oauth=ok&connection=c1", "connection=c1", "reason=x", "oauth[]=connected"]) {
      assert.doesNotThrow(() => oauthLanding(new URLSearchParams(s)), s);
      assert.equal(oauthLanding(new URLSearchParams(s)), null, s);
    }
    assert.equal(oauthLanding(new URLSearchParams("oauth=connected&oauth=error&connection=c1"))?.status, "connected");
    assert.doesNotThrow(() => oauthLanding(new URLSearchParams("oauth=error&reason=%E0%A4%A")));
  });

  test("reason text: known codes get words, unknown ones are shown as capped text", () => {
    assert.equal(oauthReasonText("invalid_state"), "The sign-in link was invalid or expired. Try connecting again.");
    assert.equal(oauthReasonText("token_exchange_failed"), "The provider did not accept the authorisation. Try connecting again.");
    assert.equal(oauthReasonText("denied"), "The provider reported: denied");
  });

  test("stripping removes only the OAuth params and keeps the others in order", () => {
    assert.equal(stripOauthParams(new URLSearchParams("a=1&oauth=connected&connection=c1&b=2")), "a=1&b=2");
    assert.equal(stripOauthParams(new URLSearchParams("oauth=error&reason=x")), "");
    assert.equal(stripOauthParams(new URLSearchParams("connection=c1&b=2")), "connection=c1&b=2");
  });
});

describe("[builder-ui] safe OAuth redirect URL", () => {
  test("https is accepted; http only for loopback in dev", () => {
    assert.equal(safeOauthUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y", { dev: false }), "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y");
    assert.equal(safeOauthUrl("http://127.0.0.1:3004/oauth/google/authorize?state=s", { dev: true }), "http://127.0.0.1:3004/oauth/google/authorize?state=s");
    assert.equal(safeOauthUrl("http://localhost:3004/x", { dev: true }), "http://localhost:3004/x");
    assert.equal(safeOauthUrl("http://127.0.0.1:3004/x", { dev: false }), null);
    assert.equal(safeOauthUrl("http://example.com/x", { dev: true }), null);
    assert.equal(safeOauthUrl("http://localhost.evil.com/x", { dev: true }), null);
  });

  test("everything else is refused", () => {
    for (const u of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      " javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:x",
      "file:///etc/passwd",
      "//evil.example/x",
      "/w/x/connections",
      "relative/path",
      "https://user:pass@example.com/x",
      "https:///nohost",
      "https://exa mple.com",
      "",
      "https://" + "a".repeat(5000) + ".com",
    ]) {
      assert.equal(safeOauthUrl(u, { dev: true }), null, u);
    }
    for (const v of [undefined, null, 5, {}, ["https://a.com"]]) assert.equal(safeOauthUrl(v as never, { dev: true }), null);
  });

  test("raw control, format and whitespace characters anywhere are refused", () => {
    for (const u of ["https://ev\nil.com/x", "https://evil.com/\tx", "https://evil.com/x\u0000", "https://evil.com/\u200bx", "https://evil.com/x\u0085", "https://evil.com/a b", "https://:@evil.com/x", "https://evil.com\\@a.com/x", "https://a.com/\u202ex"]) {
      assert.equal(safeOauthUrl(u, { dev: true }), null, JSON.stringify(u));
    }
    assert.equal(safeOauthUrl("https://accounts.example.com/a?b=c%20d&e=f", { dev: false }), "https://accounts.example.com/a?b=c%20d&e=f");
  });

  test("loopback hosts", () => {
    assert.ok(isLoopbackHost("localhost") && isLoopbackHost("127.0.0.1") && isLoopbackHost("[::1]"));
    assert.ok(!isLoopbackHost("127.0.0.1.evil.com") && !isLoopbackHost("example.com") && !isLoopbackHost(""));
  });
});
