import assert from "node:assert/strict";
import { createElement } from "react";
import { describe, test } from "node:test";
import { wireFieldControl } from "./field-control.ts";

const input = (props: Record<string, unknown> = {}) => createElement("input", props);

describe("[platform] wireFieldControl", () => {
  test("a bare control gets the generated id, so the label's htmlFor points at it", () => {
    const r = wireFieldControl(input(), { htmlFor: undefined, autoId: "a1", help: false, error: false });
    assert.equal(r.id, "a1");
    assert.equal((r.control as { props: { id: string } }).props.id, "a1");
  });

  test("an explicit id on the control wins and is what the label uses", () => {
    const r = wireFieldControl(input({ id: "mine" }), { htmlFor: undefined, autoId: "a1", help: false, error: false });
    assert.equal(r.id, "mine");
    assert.equal((r.control as { props: { id: string } }).props.id, "mine");
  });

  test("an explicit htmlFor wins and is not overwritten on the control", () => {
    const r = wireFieldControl(input(), { htmlFor: "given", autoId: "a1", help: false, error: false });
    assert.equal(r.id, "given");
    assert.equal((r.control as { props: { id: string } }).props.id, "given");
  });

  test("help and error are linked with aria-describedby; error also sets aria-invalid", () => {
    const help = wireFieldControl(input(), { htmlFor: "f", autoId: "a1", help: true, error: false }).control as { props: Record<string, unknown> };
    assert.equal(help.props["aria-describedby"], "f-help");
    assert.equal(help.props["aria-invalid"], undefined);
    const err = wireFieldControl(input(), { htmlFor: "f", autoId: "a1", help: true, error: true }).control as { props: Record<string, unknown> };
    assert.equal(err.props["aria-describedby"], "f-error");
    assert.equal(err.props["aria-invalid"], true);
  });

  test("an error overrides the control's own aria-invalid={false}", () => {
    const r = wireFieldControl(input({ "aria-invalid": false }), { htmlFor: "f", autoId: "a1", help: false, error: true }).control as { props: Record<string, unknown> };
    assert.equal(r.props["aria-invalid"], true);
  });

  test("the control's own aria-describedby is kept and extended", () => {
    const r = wireFieldControl(input({ "aria-describedby": "x" }), { htmlFor: "f", autoId: "a1", help: true, error: false }).control as { props: Record<string, unknown> };
    assert.equal(r.props["aria-describedby"], "x f-help");
  });

  test("wrappers and multiple children are left alone, and the label falls back to htmlFor", () => {
    const wrap = createElement("div", null, input());
    assert.equal(wireFieldControl(wrap, { htmlFor: undefined, autoId: "a1", help: false, error: false }).control, wrap);
    const many = [input(), input()];
    assert.equal(wireFieldControl(many, { htmlFor: "g", autoId: "a1", help: false, error: false }).id, "g");
  });
});
