import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EmitterInputSchema, type EmitterTarget } from "@wb/types";
import { HOOK_POSITION_BASE, positionIn, configErrors, defaultConfig, describeTarget, emitterInputFrom, placementOf, TARGETS, type EmitterDraft } from "./emitter-form.ts";

const ok = (d: EmitterDraft) => {
  const r = emitterInputFrom(d);
  assert.ok(r.ok, JSON.stringify(r.ok ? {} : r.errors));
  assert.ok(EmitterInputSchema.safeParse(r.value).success, JSON.stringify(EmitterInputSchema.safeParse(r.value).error?.issues));
  return r.value;
};
const errs = (d: EmitterDraft) => {
  const r = emitterInputFrom(d);
  assert.equal(r.ok, false);
  return r.ok ? {} : r.errors;
};

describe("[builder-ui] emitter form", () => {
  test("every target with a complete config builds a schema-valid EmitterInput", () => {
    const configs: Record<EmitterTarget, Record<string, unknown>> = {
      event: { eventType: "vendor.onboarded" },
      invoker: { invokerId: "inv1" },
      webhook: { url: "https://example.com/hook", headers: { "x-demo": "1" } },
      notify: { to: { kind: "role", value: "manager" }, title: "Done" },
      create_row: { table: "lines", mapping: { sku: "{{payload.sku}}", qty: 3 } },
      update_row: { table: "lines", rowRef: "$.row.id", mapping: { qty: 4 } },
      connector: { operation: "erp.create_vendor", inputs: { name: "{{row.name}}" } },
    };
    for (const target of TARGETS) {
      const v = ok({ emitOn: "run_completed", target, config: configs[target] });
      assert.equal(v.emitOn, "run_completed");
      assert.equal(v.enabled, true);
      assert.equal(v.retry, null);
      assert.equal(v.onFailure, null);
      assert.deepEqual(v.config, configs[target], "config is sent as built (non-string values keep their type)");
    }
  });

  test("a fresh emitter of a row, notify, webhook or connector target is incomplete until it is filled in", () => {
    for (const t of ["create_row", "update_row", "webhook", "connector", "event", "invoker"] as const) {
      assert.equal(emitterInputFrom({ emitOn: "run_failed", target: t, config: defaultConfig(t) }).ok, false, t);
    }
    assert.equal(emitterInputFrom({ emitOn: "run_failed", target: "notify", config: defaultConfig("notify") }).ok, true);
  });

  test("placement: state hooks need a state, transition needs a transition, run hooks carry neither", () => {
    const config = { eventType: "e" };
    assert.ok(errs({ emitOn: "state_enter", target: "event", config }).stateKey);
    assert.ok(errs({ emitOn: "state_exit", target: "event", config, stateKey: " " }).stateKey);
    assert.ok(errs({ emitOn: "transition", target: "event", config }).transitionKey);
    const s = ok({ emitOn: "state_enter", target: "event", config, stateKey: "review", transitionKey: "stray" });
    assert.equal(s.stateKey, "review");
    assert.equal(s.transitionKey, undefined);
    const r = ok({ emitOn: "run_completed", target: "event", config, stateKey: "stray" });
    assert.equal(r.stateKey, undefined);
    assert.equal(ok({ emitOn: "transition", target: "event", config, transitionKey: "go", position: 2 }).position, 2);
    assert.deepEqual(["state_enter", "state_exit", "transition", "run_completed", "run_failed"].map((e) => placementOf(e as never)), ["state", "state", "transition", "run", "run"]);
  });

  test("webhook URLs must be http(s); notify needs a recipient value where the kind takes one", () => {
    assert.ok(configErrors("webhook", { url: "example.com/x" }).url);
    assert.ok(configErrors("webhook", { url: "ftp://example.com/x" }).url);
    assert.ok(configErrors("webhook", { url: "https://example.com", headers: "x" }).headers);
    assert.deepEqual(configErrors("webhook", { url: "http://example.com" }), {});
    assert.ok(configErrors("notify", { to: { kind: "role" }, title: "t" }).notifyValue);
    assert.ok(configErrors("notify", { to: { kind: "nobody" }, title: "t" }).notifyKind);
    assert.ok(configErrors("notify", { to: { kind: "admins" }, title: " " }).title);
    assert.deepEqual(configErrors("notify", { to: { kind: "starter" }, title: "t" }), {});
  });

  test("retry and failure policy are validated and normalised like a transition's post-actions", () => {
    const base: EmitterDraft = { emitOn: "run_completed", target: "event", config: { eventType: "e" } };
    assert.ok(errs({ ...base, retry: { max: -1, backoff: "fixed", baseSeconds: 5 } }).retryMax);
    const v = ok({ ...base, retry: { max: 3, backoff: "fixed", baseSeconds: 5 }, onFailure: { notify: ["admin", ""], fireTransition: "" }, enabled: false });
    assert.deepEqual(v.retry, { max: 3, backoff: "fixed", baseSeconds: 5 });
    assert.deepEqual(v.onFailure, { notify: ["admin"] });
    assert.equal(v.enabled, false);
  });

  test("a connector emitter still needs an operation", () => {
    assert.ok(errs({ emitOn: "state_enter", stateKey: "a", target: "connector", config: { operation: " ", inputs: {} } }).operation);
  });

  test("target summaries", () => {
    assert.equal(describeTarget("create_row", { table: "lines" }), "lines");
    assert.equal(describeTarget("event", {}), "no event type yet");
    assert.equal(describeTarget("notify", { to: { kind: "admins" } }), "Workspace admins");
  });

  test("webhook headers may not have empty values", () => {
    assert.ok(configErrors("webhook", { url: "https://e.com", headers: { "x-a": "" } }).headers);
    assert.deepEqual(configErrors("webhook", { url: "https://e.com", headers: { "x-a": "1" } }), {});
  });

  test("positions: connector cards first, other post-actions after them, so no two emitters of a hook tie", () => {
    assert.equal(positionIn("connector-list", 3), 3);
    assert.equal(positionIn("other-list", 0), HOOK_POSITION_BASE);
    assert.ok(positionIn("connector-list", 999) < positionIn("other-list", 0));
    assert.equal(positionIn("only-list", 4), 4);
  });
});
