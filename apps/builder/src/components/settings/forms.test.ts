import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { WorkspaceDTO } from "@wb/types";
import { draftOf, inviteEmailsError, isUnsaved, rebaseDraft, splitDomains, splitEmails, updateOf, validateDraft } from "./forms.ts";

const ws: WorkspaceDTO = { id: "w", name: "Acme", slug: "acme", ownerId: "u", allowedEmailDomains: ["acme.com"], defaultRoleKeys: ["ops"], settings: {}, maxInvokeDepth: 5 };

describe("[builder-ui] workspace form", () => {
  test("splitDomains lower-cases, strips @ and de-duplicates", () => assert.deepEqual(splitDomains("@Acme.com, acme.in;ACME.com\nx.io"), ["acme.com", "acme.in", "x.io"]));

  test("an untouched draft is valid, unchanged and sends nothing", () => {
    const d = draftOf(ws);
    assert.deepEqual(validateDraft(d), {});
    assert.equal(isUnsaved(draftOf(ws), d), false);
    assert.deepEqual(updateOf(draftOf(ws), d), {});
  });

  test("only the changed fields are sent", () => {
    const d = { ...draftOf(ws), name: " Acme Ops ", maxInvokeDepth: "8", domains: "acme.com, acme.in", defaultRoleKeys: [] };
    assert.deepEqual(updateOf(draftOf(ws), d), { name: "Acme Ops", maxInvokeDepth: 8, allowedEmailDomains: ["acme.com", "acme.in"], defaultRoleKeys: [] });
    assert.equal(isUnsaved(draftOf(ws), d), true);
  });

  test("validation", () => {
    const d = { ...draftOf(ws), name: "  ", slug: "Bad Slug!", domains: "nope, ok.com", maxInvokeDepth: "0" };
    const e = validateDraft(d);
    assert.ok(e.name && e.slug && e.domains && e.maxInvokeDepth);
    assert.match(e.domains ?? "", /nope/);
    assert.equal(validateDraft({ ...draftOf(ws), maxInvokeDepth: "51" }).maxInvokeDepth !== undefined, true);
    assert.equal(validateDraft({ ...draftOf(ws), maxInvokeDepth: "1.5" }).maxInvokeDepth !== undefined, true);
    assert.equal(validateDraft({ ...draftOf(ws), slug: "ACME-2" }).slug, undefined);
  });

  test("name is 1 to 80 characters, like the server", () => {
    assert.equal(validateDraft({ ...draftOf(ws), name: "A" }).name, undefined);
    assert.ok(validateDraft({ ...draftOf(ws), name: "x".repeat(81) }).name);
  });

  test("domains follow the server's pattern (punycode, digits) and slugs may not look like ids", () => {
    assert.equal(validateDraft({ ...draftOf(ws), domains: "xn--bcher-kva.example, 123.io, a-b.c" }).domains, undefined);
    assert.ok(validateDraft({ ...draftOf(ws), domains: "-bad.com" }).domains);
    assert.ok(validateDraft({ ...draftOf(ws), slug: "0190f2a4-1b2c-7d3e-8f40-a1b2c3d4e5f6" }).slug);
    assert.equal(validateDraft({ ...draftOf(ws), slug: "a".repeat(48) }).slug, undefined);
    assert.ok(validateDraft({ ...draftOf(ws), slug: "a".repeat(49) }).slug);
  });

  test("only changed fields are validated", () => {
    const stale = { ...draftOf(ws), name: "x".repeat(90), domains: "-legacy-.com" };
    assert.deepEqual(validateDraft({ ...stale, maxInvokeDepth: "9" }, stale), {});
    assert.ok(validateDraft({ ...stale, name: "" }, stale).name);
  });

  test("updateOf diffs against the baseline the draft was seeded from, not the latest saved workspace", () => {
    const base = draftOf(ws);
    const other = { ...ws, name: "Renamed by admin B" };
    // the user only touched the depth; the name in the draft is the stale seed
    const d = { ...base, maxInvokeDepth: "9" };
    assert.deepEqual(updateOf(base, d), { maxInvokeDepth: 9 });
    assert.equal("name" in updateOf(base, d), false);
    // rebase follows the refetch for untouched fields and keeps the touched one
    const r = rebaseDraft(base, d, draftOf(other));
    assert.equal(r.name, "Renamed by admin B");
    assert.equal(r.maxInvokeDepth, "9");
    assert.deepEqual(updateOf(draftOf(other), r), { maxInvokeDepth: 9 });
  });

  test("slug is compared lower-cased", () => assert.deepEqual(updateOf(draftOf(ws), { ...draftOf(ws), slug: "ACME" }), {}));
});

describe("[builder-ui] invite emails", () => {
  test("splitEmails", () => assert.deepEqual(splitEmails("A@x.com, b@y.com\nA@x.com;"), ["a@x.com", "b@y.com"]));
  test("errors", () => {
    assert.match(inviteEmailsError("") ?? "", /at least one/i);
    assert.match(inviteEmailsError("nope, a@b.co") ?? "", /nope/);
    assert.match(inviteEmailsError(Array.from({ length: 51 }, (_, i) => `u${i}@x.com`).join(",")) ?? "", /50/);
    assert.equal(inviteEmailsError("a@b.co"), null);
  });
});
