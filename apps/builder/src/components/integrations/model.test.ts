import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ConnectorDTO, IntegrationOperation } from "@wb/types";
import { connectorDirty, connectorDraftOf, connectorIssues, connectorPatchOf, opDirty, opDraftOf, opIssues, opPatchOf, parseTestInput, stringMap } from "./model.ts";

const connector: ConnectorDTO = { id: "c1", key: "kyc", name: "KYC", description: null, baseUrl: "http://127.0.0.1:3004", authType: "api_key_header", authConfig: { header: "X-Key" }, defaultHeaders: {}, timeoutMs: 10000, hasSecret: true, enabled: true };
const op: IntegrationOperation = {
  id: "o1", connectorId: "c1", key: "pincode", name: "Pincode", description: null, method: "GET", path: "/pincode", query: { pin: "{{inputs.pin}}" }, headers: {}, body: null,
  inputs: [{ key: "pin", label: "PIN", type: "string", required: true }], inputSchema: { type: "object", "x-wb-type": "object" } as never,
  outputMapping: { city: "$.city" }, outputSchema: null, successCondition: null, errorMessage: null, readOnly: true, idempotent: false,
};

describe("[builder-ui] integrations model", () => {
  test("switching a connector off or on is its own one-field patch and makes the draft dirty", () => {
    const d = connectorDraftOf(connector);
    assert.equal(d.enabled, true);
    assert.deepEqual(connectorPatchOf(connector, { ...d, enabled: false }), { enabled: false });
    assert.equal(connectorDirty(connector, { ...d, enabled: false }), true);
    const off = { ...connector, enabled: false };
    assert.deepEqual(connectorPatchOf(off, { ...connectorDraftOf(off), enabled: true }), { enabled: true });
    assert.equal(connectorPatchOf(off, connectorDraftOf(off)), null);
  });
  test("an unchanged operation draft is clean and sends no schemas", () => {
    const d = opDraftOf(op);
    assert.equal(opDirty(d, opDraftOf(op)), false);
    assert.deepEqual(opIssues(d), []);
    assert.ok(!("inputSchema" in opPatchOf(d)) && !("outputSchema" in opPatchOf(d)));
  });
  test("operation issues: key, path, duplicate inputs, bad JSONPath", () => {
    const d = { ...opDraftOf(op), key: "A", path: "x", inputs: [op.inputs[0]!, op.inputs[0]!], mapping: [{ name: "c", path: "$.a[" }] };
    const issues = opIssues(d).join("|");
    assert.match(issues, /Key:/);
    assert.match(issues, /Path must start with \//);
    assert.match(issues, /declared twice/);
    assert.match(issues, /invalid JSONPath/);
  });
  test("a GET sends no body and edits make the draft dirty", () => {
    const d = { ...opDraftOf(op), body: { a: 1 } };
    assert.equal(opPatchOf(d).body, null);
    assert.equal(opDirty({ ...opDraftOf(op), name: "Other" }, opDraftOf(op)), true);
  });
  test("connector patch has only the changed fields; base URL trailing slashes are ignored", () => {
    const d = connectorDraftOf(connector);
    assert.equal(connectorPatchOf(connector, { ...d, baseUrl: "http://127.0.0.1:3004/" }), null);
    assert.deepEqual(connectorPatchOf(connector, { ...d, baseUrl: "http://127.0.0.1:3005", timeoutMs: "5000" }), { baseUrl: "http://127.0.0.1:3005", timeoutMs: 5000 });
    assert.deepEqual(connectorPatchOf(connector, { ...d, authType: "basic", username: "u" }), { authType: "basic", authConfig: { username: "u" } });
  });
  test("oauth2 client credentials: token URL, client id and scope go to authConfig; both fields are required", () => {
    const d = { ...connectorDraftOf(connector), authType: "oauth2_client_credentials" as const, tokenUrl: " https://auth.test/token ", clientId: " cid ", scope: " read write " };
    assert.deepEqual(connectorPatchOf(connector, d), { authType: "oauth2_client_credentials", authConfig: { tokenUrl: "https://auth.test/token", clientId: "cid", scope: "read write" } });
    assert.deepEqual(connectorPatchOf(connector, { ...d, scope: "" })?.authConfig, { tokenUrl: "https://auth.test/token", clientId: "cid" });
    assert.deepEqual(Object.keys(connectorIssues({ ...d, tokenUrl: "ftp://x", clientId: " " })).sort(), ["clientId", "tokenUrl"]);
    assert.deepEqual(connectorIssues(d), {});
    const saved: ConnectorDTO = { ...connector, authType: "oauth2_client_credentials", authConfig: { tokenUrl: "https://auth.test/token", clientId: "cid", scope: "read write" } };
    assert.equal(connectorPatchOf(saved, connectorDraftOf(saved)), null);
    assert.equal(connectorDraftOf(saved).tokenUrl, "https://auth.test/token");
  });
  test("a client id linked to a named secret is shown as a link, kept when other fields are saved, and needs no text", () => {
    const saved: ConnectorDTO = { ...connector, authType: "oauth2_client_credentials", authConfig: { tokenUrl: "https://auth.test/token", clientId: { secret: "PAY_ID" }, scope: "read" } };
    const d = connectorDraftOf(saved);
    assert.deepEqual([d.clientIdLink, d.clientId], ["PAY_ID", ""]);
    assert.equal(connectorPatchOf(saved, d), null);
    assert.deepEqual(connectorPatchOf(saved, { ...d, timeoutMs: "5000" }), { timeoutMs: 5000 });
    assert.deepEqual(connectorPatchOf(saved, { ...d, scope: "write" })?.authConfig, { tokenUrl: "https://auth.test/token", clientId: { secret: "PAY_ID" }, scope: "write" });
    assert.deepEqual(connectorIssues(d), {});
    assert.equal(connectorDraftOf({ ...saved, authConfig: { ...saved.authConfig, clientId: { secret: "PAY_ID", extra: 1 } } }).clientIdLink, "");
  });
  test("connector issues and dirtiness with an invalid timeout", () => {
    const d = { ...connectorDraftOf(connector), timeoutMs: "50", baseUrl: "ftp://x", key: "K" };
    assert.deepEqual(Object.keys(connectorIssues(d)).sort(), ["baseUrl", "key", "timeoutMs"]);
    assert.equal(connectorDirty(connector, d), true);
    assert.equal(connectorDirty(connector, connectorDraftOf(connector)), false);
  });
  test("stringMap accepts only text values", () => {
    assert.deepEqual(stringMap({ a: "b" }), { a: "b" });
    assert.equal(stringMap({ a: 1 }), null);
    assert.equal(stringMap([]), null);
  });
  test("test inputs are parsed by declared type", () => {
    assert.deepEqual(parseTestInput({ type: "number" }, "12"), { value: 12 });
    assert.deepEqual(parseTestInput({ type: "number" }, "x"), { error: "Not a number" });
    assert.deepEqual(parseTestInput({ type: "string" }, " "), {});
    assert.deepEqual(parseTestInput({ type: "object" }, "[1]"), { error: "Expected a JSON object" });
    assert.deepEqual(parseTestInput({ type: "any" }, "hello"), { value: "hello" });
    assert.deepEqual(parseTestInput({ type: "boolean" }, undefined), { value: false });
  });
});

describe("[builder-ui] integrations client checks (review)", () => {
  const base = connectorDraftOf(connector);
  test("base URL scheme must be lowercase http or https", () => {
    assert.equal(connectorIssues({ ...base, baseUrl: "HTTPS://a.test" }).baseUrl !== undefined, true);
    assert.equal(connectorIssues({ ...base, baseUrl: "Http://a.test" }).baseUrl !== undefined, true);
    assert.equal(connectorIssues({ ...base, baseUrl: "https://a.test" }).baseUrl, undefined);
    assert.equal(connectorIssues({ ...base, baseUrl: " http://127.0.0.1:3004 " }).baseUrl, undefined);
  });
  test("operation paths starting with // or /\\ are refused", () => {
    const d = opDraftOf(op);
    assert.ok(opIssues({ ...d, path: "//evil.test/x" }).length > 0);
    assert.ok(opIssues({ ...d, path: "/\\evil.test" }).length > 0);
    assert.deepEqual(opIssues({ ...d, path: "/a//b" }), []);
  });
  test("operation header values must be strings", () => {
    const d = opDraftOf(op);
    assert.ok(opIssues({ ...d, headers: { A: 1 } }).length > 0);
    assert.ok(opIssues({ ...d, headers: { A: { b: 1 } } }).length > 0);
    assert.deepEqual(opIssues({ ...d, headers: { A: "{{inputs.pin}}" } }), []);
  });
});
