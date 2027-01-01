import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { addPurposeError, draftError, DELIVERY_TONE, extractTokens, insertToken, isEdited, deliveryReason, isOpenDelivery, previewValues, ruleKey, tokenError } from "./notifications-view.ts";

describe("[builder-ui] notification template tokens", () => {
  test("extractTokens lists each {{name}} once, in first-seen order, subject first", () => {
    assert.deepEqual(extractTokens("Hi {{ name }}", "Code {{code}} for {{name}} {{ link }}"), ["name", "code", "link"]);
    assert.deepEqual(extractTokens(null, "plain"), []);
  });
  test("tokenError mirrors the server's placeholder rule", () => {
    assert.equal(tokenError("order_id"), null);
    assert.match(tokenError("Order")!, /lowercase/);
    assert.match(tokenError("1abc")!, /lowercase/);
    assert.match(tokenError("")!, /name/i);
  });
  test("insertToken puts {{name}} at the caret and returns the new caret", () => {
    assert.deepEqual(insertToken("Hello !", 6, 6, "name"), { text: "Hello {{name}}!", caret: 14 });
    assert.deepEqual(insertToken("Hello world", 6, 11, "name"), { text: "Hello {{name}}", caret: 14 });
  });
  test("previewValues keeps typed samples and fills the rest with a visible placeholder", () => {
    assert.deepEqual(previewValues(["a", "b"], { a: "1" }), { a: "1", b: "sample_b" });
  });
});

describe("[builder-ui] notification template draft", () => {
  test("an email needs a subject; sms and whatsapp send none", () => {
    assert.match(draftError("email", "", "body")!, /subject/i);
    assert.equal(draftError("email", "Hi", "body"), null);
    assert.equal(draftError("sms", "", "body"), null);
    assert.match(draftError("sms", "ignored", "body")!, /no subject/i);
  });
  test("needs a body and refuses a stray brace", () => {
    assert.match(draftError("sms", "", "  ")!, /body/i);
    assert.match(draftError("sms", "", "Hello {{name")!, /placeholder/i);
    assert.match(draftError("sms", "", "Hello {{Name}}")!, /lowercase/);
  });
});

describe("[builder-ui] notification defaults", () => {
  test("a security purpose cannot be switched off, by its name or a sub-purpose", () => {
    assert.match(addPurposeError("otp", [])!, /always sent/i);
    assert.match(addPurposeError("login.new_device", [])!, /always sent/i);
    assert.equal(addPurposeError("order_update", []), null);
  });
  test("a purpose must match the server's pattern", () => {
    assert.match(addPurposeError("Order Update", [])!, /lowercase/);
    assert.match(addPurposeError("", [])!, /purpose/i);
  });
  test("ruleKey identifies a role, purpose and channel", () => {
    assert.equal(ruleKey({ roleKey: "member", purpose: "p", channel: "sms" }), "member|p|sms");
  });
});

describe("[builder-ui] delivery tones", () => {
  test("every status has a tone", () => {
    for (const s of ["queued", "sending", "retrying", "sent", "failed", "dead", "skipped"] as const) assert.ok(DELIVERY_TONE[s]);
    assert.equal(DELIVERY_TONE.failed, "danger");
    assert.equal(DELIVERY_TONE.sent, "success");
  });
});

describe("[builder-ui] notification editor dirtiness", () => {
  const published = { subject: "Hi", body: "Body", note: null };
  test("an untouched published template (no draft) is not edited: no draft or new version from Preview or Publish", () => {
    assert.equal(isEdited(published, false, { subject: "Hi", body: "Body", note: "" }), false);
  });
  test("a changed subject, body or note is edited", () => {
    assert.equal(isEdited(published, false, { subject: "Hi", body: "Body 2", note: "" }), true);
    assert.equal(isEdited(published, false, { subject: "Hey", body: "Body", note: "" }), true);
    assert.equal(isEdited(published, false, { subject: "Hi", body: "Body", note: "why" }), true);
  });
  test("with a draft, the draft's own note is the baseline", () => {
    assert.equal(isEdited({ ...published, note: "n" }, true, { subject: "Hi", body: "Body", note: "n" }), false);
    assert.equal(isEdited({ ...published, note: "n" }, true, { subject: "Hi", body: "Body", note: "" }), true);
  });
  test("a template that does not exist yet is always edited", () => assert.equal(isEdited(undefined, false, { subject: "", body: "", note: "" }), true));
});

describe("[builder-ui] test-send polling", () => {
  test("a delivery is polled until it reaches a final status", () => {
    for (const s of ["queued", "sending", "retrying"] as const) assert.equal(isOpenDelivery(s), true);
    for (const s of ["sent", "failed", "dead", "skipped"] as const) assert.equal(isOpenDelivery(s), false);
  });
});

describe("[builder-ui] delivery reason line", () => {
  test("a skipped delivery says who switched it off, with no raw code", () => {
    assert.equal(deliveryReason({ status: "skipped", errorCode: "preference_off", error: "switched off by the recipient" }), "Not sent: the recipient switched this off.");
    assert.equal(deliveryReason({ status: "skipped", errorCode: "preference_off", error: "switched off by a role preference" }), "Not sent: a role default switches this off.");
  });
  test("a failed delivery keeps the code and text; none means no line", () => {
    assert.equal(deliveryReason({ status: "failed", errorCode: "smtp_rejected", error: "mailbox full" }), "smtp_rejected: mailbox full");
    assert.equal(deliveryReason({ status: "sent", errorCode: null, error: null }), null);
  });
});
