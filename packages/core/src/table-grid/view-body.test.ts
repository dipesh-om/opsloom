import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SaveViewRequestSchema } from "@wb/types";
import type { SortSpec, ViewDTO } from "@wb/types";
import { bodyOfView, sortFields } from "./view-body.ts";

const k: SortSpec = { column: "amount", dir: "asc" };
const view = (sorts: SortSpec[]): ViewDTO =>
  ({ id: "v1", name: "V", scope: "personal", ownerId: "u", isDefault: false, filters: [], sorts, sort: sorts[0] ?? null, search: null, columns: [], groupBy: null }) as unknown as ViewDTO;

describe("[ops-ui] view save body", () => {
  test("none to some sends sorts only", () => {
    const body = bodyOfView(view([]), { ...sortFields([k, { column: "stage", dir: "desc" }]) });
    assert.equal(SaveViewRequestSchema.safeParse(body).success, true);
    assert.equal(body.sort, undefined);
  });
  test("some to none sends sort null only", () => {
    const body = bodyOfView(view([k]), { ...sortFields([]) });
    assert.equal(SaveViewRequestSchema.safeParse(body).success, true);
    assert.equal(body.sort, null);
    assert.equal(body.sorts, undefined);
  });
  test("no sort override keeps the view's own sort", () => {
    assert.equal(SaveViewRequestSchema.safeParse(bodyOfView(view([k]), { name: "R" })).success, true);
  });
});
