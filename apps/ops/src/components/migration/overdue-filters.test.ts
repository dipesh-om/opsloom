import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { canOpenMigrationOverdue } from "./overdue-access.ts";
import { parseOverdueFilters, toOverdueSearchParams } from "./overdue-filters.ts";

describe("[ops] overdue filters", () => {
  test("parse keeps known keys and drops a bad age", () => {
    const sp = new URLSearchParams("workflow=w1&table=t1&minAgeHours=24&other=x");
    assert.deepEqual(parseOverdueFilters(sp), { workflow: "w1", table: "t1", minAgeHours: "24" });
    assert.deepEqual(parseOverdueFilters(new URLSearchParams("minAgeHours=soon")), {});
    assert.deepEqual(parseOverdueFilters(new URLSearchParams("minAgeHours=-3")), {});
  });

  test("write replaces the filter keys and keeps the rest", () => {
    const out = toOverdueSearchParams({ workflow: "w2" }, new URLSearchParams("workflow=w1&table=t1&keep=1"));
    assert.equal(out.toString(), "keep=1&workflow=w2");
  });
});

describe("[ops] who opens the overdue queue", () => {
  test("owner, admin and a holder of the permission; nobody else", () => {
    assert.equal(canOpenMigrationOverdue({ role: "owner", permissions: [] }), true);
    assert.equal(canOpenMigrationOverdue({ role: "admin", permissions: [] }), true);
    assert.equal(canOpenMigrationOverdue({ role: "member", permissions: ["migration_overdue_manage"] }), true);
    assert.equal(canOpenMigrationOverdue({ role: "member", permissions: ["manage_members"] }), false);
    assert.equal(canOpenMigrationOverdue({ role: "member", permissions: [] }), false);
  });
});
