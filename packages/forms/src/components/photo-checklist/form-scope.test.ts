import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formPendingScope, pendingLockName, shouldDropFormCopies } from "./form-scope.ts";
import { pendingScope } from "./pending-store.ts";

describe("[forms] photo checklist form device scope", () => {
  test("a form field never shares a scope or lock name with the record page editor", () => {
    const record = pendingScope("u1", "w1", "t1", "r1", "c1");
    const form = formPendingScope("u1", "w1", "t1", "r1", "c1", "checks");
    assert.notEqual(form, record);
    assert.notEqual(pendingLockName(form), pendingLockName(record));
    assert.ok(form.startsWith("form:"));
    // the same field of the same form maps to the same scope; another field or user does not
    assert.equal(form, formPendingScope("u1", "w1", "t1", "r1", "c1", "checks"));
    assert.notEqual(form, formPendingScope("u1", "w1", "t1", "r1", "c1", "other"));
    assert.notEqual(form, formPendingScope("u2", "w1", "t1", "r1", "c1", "checks"));
    // a record page scope can never be read as a form one, whatever the ids hold
    assert.ok(!record.startsWith("form:"));
  });

  test("device copies are dropped when the form leaves without submit and after a successful submit, not while it is open", () => {
    assert.equal(shouldDropFormCopies({ unmounted: true, submitted: false }), true);
    assert.equal(shouldDropFormCopies({ unmounted: false, submitted: true }), true);
    assert.equal(shouldDropFormCopies({ unmounted: false, submitted: false }), false);
  });
});
