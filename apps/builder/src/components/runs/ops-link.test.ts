import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { opsRecordUrl, opsRunUrl } from "./ops-link.ts";

const WS = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a00";
const T = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a01";
const R = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a02";
const saved = process.env.NEXT_PUBLIC_OPS_URL;
afterEach(() => {
  if (saved === undefined) delete process.env.NEXT_PUBLIC_OPS_URL;
  else process.env.NEXT_PUBLIC_OPS_URL = saved;
});

describe("[builder-ui] ops links", () => {
  test("a bound run links to its row in the ops app", () => {
    process.env.NEXT_PUBLIC_OPS_URL = "https://ops.example.test";
    assert.equal(opsRecordUrl(WS, { tableId: T, rowId: R }), `https://ops.example.test/${WS}/t/${T}/r/${R}`);
  });

  test("a standalone run has no record", () => {
    assert.equal(opsRecordUrl(WS, { tableId: null, rowId: null }), null);
    assert.equal(opsRecordUrl(WS, { tableId: T, rowId: null }), null);
  });

  test("ids that are not ids never reach a URL", () => {
    assert.equal(opsRecordUrl(WS, { tableId: "../admin", rowId: R }), null);
    assert.equal(opsRecordUrl(WS, { tableId: T, rowId: "r?x=1#frag" }), null);
    assert.equal(opsRecordUrl("a/b", { tableId: T, rowId: R }), null);
    assert.equal(opsRecordUrl("", { tableId: T, rowId: R }), null);
  });

  test("a slug or an id both work as the workspace", () => {
    process.env.NEXT_PUBLIC_OPS_URL = "https://ops.example.test/";
    assert.equal(opsRecordUrl("acme", { tableId: T, rowId: R }), `https://ops.example.test/acme/t/${T}/r/${R}`);
  });

  test("the run link in ops", () => {
    process.env.NEXT_PUBLIC_OPS_URL = "https://ops.example.test";
    assert.equal(opsRunUrl(WS, R), `https://ops.example.test/${WS}/runs/${R}`);
    assert.equal(opsRunUrl(WS, "nope/../x"), null);
  });
});
