import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Problem } from "@wb/types";
import { describeProblem, gotoPlan, groupProblems, problemTab, problemTarget, tabSeverity } from "./problems.ts";

const err = (code: string, message: string, path?: string): Problem => ({ level: "error", code, message, ...(path ? { path } : {}) });

describe("[builder-ui] validation problems", () => {
  test("groups errors before warnings and keeps order", () => {
    const g = groupProblems([{ level: "warning", code: "dead_end", message: "w1" }, err("x", "e1"), err("y", "e2")]);
    assert.deepEqual(g.errors.map((p) => p.message), ["e1", "e2"]);
    assert.deepEqual(g.warnings.map((p) => p.message), ["w1"]);
  });

  test("structured type issues read Type error · boundary · path: expected", () =>
    assert.equal(
      describeProblem({
        ...err("type_mismatch", "x"),
        details: { boundary: "emitter:e1", issues: [{ path: "$.amount", expected: "number", message: "Text where a number is needed" }] },
      } as Problem),
      "Type error · emitter:e1 · $.amount: expected number",
    ));

  test("a mapping_type problem gets its boundary from the path and its expectation from the message", () => {
    assert.equal(
      describeProblem(err("mapping_type", "transition:submit.qty: Expected number, got text", "transitions.submit.mappings")),
      "Type error · transition:submit · $.qty: expected number",
    );
    assert.equal(
      describeProblem(err("mapping_type", "emitter:e1.amount: Expected number, got text", "emitters.e1.payloadMapping")),
      "Type error · emitter:e1 · $.amount: expected number",
    );
    assert.equal(describeProblem(err("mapping_type", "boom", "transitions.submit.mappings")), "Type error · transition:submit · boom");
  });

  test("a type problem without 'Expected' does not repeat the boundary or invent an expectation", () => {
    assert.equal(
      describeProblem(err("mapping_type", "transition:submit.qty: Values not in target: a", "transitions.submit.mappings")),
      "Type error · transition:submit · $.qty: Values not in target: a",
    );
    assert.equal(
      describeProblem(err("mapping_type", "transition:submit: Type mismatch", "transitions.submit.mappings")),
      "Type error · transition:submit · Type mismatch",
    );
  });

  test("any other problem is its message", () => assert.equal(describeProblem(err("unreachable", "State 'x' cannot be reached")), "State 'x' cannot be reached"));

  test("a problem path points at the state or transition it is under", () => {
    assert.deepEqual(problemTarget("transitions.go.checks.c"), { kind: "transition", key: "go" });
    assert.deepEqual(problemTarget("states.island"), { kind: "state", key: "island" });
    assert.equal(problemTarget("emitters.e1.payloadMapping"), null);
    assert.equal(problemTarget("binding.startCondition"), null);
    assert.equal(problemTarget(undefined), null);
  });
});

describe("[builder-ui] validation problems by inspector tab", () => {
  test("maps a transition path segment to its tab; the rest to none", () => {
    assert.equal(problemTab("transitions.go.checks.c"), "Checks");
    assert.equal(problemTab("transitions.go.inputSchema"), "Form"); // the server's invalid_schema path
    assert.equal(problemTab("transitions.go.preCalls.p1.pass"), "API checks");
    assert.equal(problemTab("transitions.go.transforms.refund.inputs"), "Transforms");
    assert.equal(problemTab("transitions.close.commitEffects.f"), "In-commit effects");
    assert.equal(problemTab("transitions.go.allowedRoles"), "Access");
    assert.equal(problemTab("transitions.go.escalationRoles"), "Access");
    assert.equal(problemTab("transitions.go.condition"), "Access");
    assert.equal(problemTab("transitions.go.formId"), "Form");
    assert.equal(problemTab("transitions.submit.mappings"), "Form");
    assert.equal(problemTab("transitions.go.onPrecheckFailure.notify"), "Checks"); // the failure policy is edited with the checks
    assert.equal(problemTab("transitions.go.onPrecheckFailure.fireTransition"), "Checks");
    for (const seg of ["systemOnly", "requireAssignee", "fourEyes", "escalateAfterHours"]) assert.equal(problemTab(`transitions.go.${seg}`), "Access", seg);
    assert.equal(problemTab("transitions.go"), null);
    assert.equal(problemTab("states.island"), null);
    assert.equal(problemTab(undefined), null);
  });

  test("tabSeverity: errors win over warnings, only this transition's problems count", () => {
    const w = (path: string): Problem => ({ level: "warning", code: "w", message: "w", path });
    const sev = tabSeverity([w("transitions.go.checks.a"), err("x", "e", "transitions.go.checks.b"), w("transitions.go.transforms.t"), err("x", "e", "transitions.other.checks.z"), err("x", "e")], "go");
    assert.deepEqual(sev, { Checks: "error", Transforms: "warning" });
  });

  test("tabSeverity: an emitter problem lands on the After tab of its own transition only", () => {
    const emitters = [{ id: "e1", transitionKey: "go" }, { id: "e2", transitionKey: "other" }];
    const sev = tabSeverity([err("x", "e", "emitters.e1.config"), err("x", "e", "emitters.e2.payloadMapping"), err("x", "e", "emitters.gone")], "go", emitters);
    assert.deepEqual(sev, { After: "error" });
    assert.deepEqual(tabSeverity([err("x", "e", "emitters.e1.config")], "go"), {});
  });

  test("gotoPlan names the item and the tab a problem belongs to", () => {
    const emitters = [{ id: "e1", transitionKey: "go" }, { id: "e2", stateKey: "review" }, { id: "e3" }];
    assert.deepEqual(gotoPlan("transitions.go.checks.c1"), { target: { kind: "transition", key: "go" }, tab: "Checks" });
    assert.deepEqual(gotoPlan("transitions.go"), { target: { kind: "transition", key: "go" }, tab: null });
    assert.deepEqual(gotoPlan("states.island"), { target: { kind: "state", key: "island" }, tab: null });
    assert.deepEqual(gotoPlan("emitters.e1.config", emitters), { target: { kind: "transition", key: "go" }, tab: "After" });
    assert.deepEqual(gotoPlan("emitters.e2.config", emitters), { target: { kind: "state", key: "review" }, tab: null });
    assert.equal(gotoPlan("emitters.e3.config", emitters), null);
    assert.equal(gotoPlan("emitters.gone", emitters), null);
    assert.equal(gotoPlan(undefined), null);
  });
});
