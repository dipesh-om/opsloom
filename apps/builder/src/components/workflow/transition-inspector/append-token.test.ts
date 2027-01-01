import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendToken } from "./append-token.ts";

describe("[builder-ui] appendToken", () => {
  it("is the token alone in an empty text", () => {
    assert.equal(appendToken("", "{{row.amount}}"), "{{row.amount}}");
  });
  it("separates a token from words with one space, never doubling an existing one", () => {
    assert.equal(appendToken("Amount is", "{{row.amount}}"), "Amount is {{row.amount}}");
    assert.equal(appendToken("Amount is ", "{{row.amount}}"), "Amount is {{row.amount}}");
    assert.equal(appendToken("Line one\n", "{{run.state}}"), "Line one\n{{run.state}}");
  });
  it("keeps a token that follows an opening bracket or quote tight, each of them", () => {
    for (const open of ["(", "[", "{", '"', "'", "`"]) assert.equal(appendToken(open, "{{row.id}}"), `${open}{{row.id}}`, open);
    assert.equal(appendToken("Order (", "{{row.id}}"), "Order ({{row.id}}");
  });
  it("treats any whitespace as a separator already, and a closing mark or word as needing one", () => {
    assert.equal(appendToken("a\t", "{{x}}"), "a\t{{x}}");
    assert.equal(appendToken("a\r\n", "{{x}}"), "a\r\n{{x}}");
    for (const end of [")", "]", "}", ".", ":", "x", "9", "}}"]) assert.equal(appendToken(`a${end}`, "{{x}}"), `a${end} {{x}}`, end);
  });
  it("keeps the text and the token byte for byte (a token is never split or trimmed)", () => {
    assert.equal(appendToken("  two  spaces ", "{{row.a}}"), "  two  spaces {{row.a}}");
    assert.equal(appendToken("Hi", "{{ row.a }}"), "Hi {{ row.a }}");
  });
});
