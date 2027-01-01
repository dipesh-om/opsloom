import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

const SRC = path.join(import.meta.dirname, "..");
const SELF = new Set(["no-secrets.test.ts"]);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(tsx?|mjs|jsx?)$/.test(e.name) && !SELF.has(e.name) ? [path.join(dir, e.name)] : [],
  );
}

// The console talks only to the platform API (D8): no service-role key and no direct database client.
const FORBIDDEN: [string, RegExp][] = [
  ["SUPABASE_SECRET_KEY", /SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE/],
  ["pg", /(from|import|require\()\s*\(?\s*["'](pg|pg-pool|postgres|node:pg)["']/],
  ["server DB client", /(from|import|require\()\s*\(?\s*["'](@prisma\/client|drizzle-orm[^"']*|kysely|typeorm|knex|@supabase\/postgres-js)["']/],
  ["relative import of server code", /from\s+["'][^"']*apps\/server[^"']*["']/],
  ["DATABASE_URL", /DATABASE_URL|POSTGRES_URL/],
];

describe("[platform-admin] console holds no secrets or DB clients", () => {
  const files = walk(SRC);
  test("sources are found", () => assert.ok(files.length > 20));
  for (const [name, re] of FORBIDDEN) {
    test(`no file references ${name}`, () => {
      const hits = files.filter((f) => re.test(readFileSync(f, "utf8"))).map((f) => path.relative(SRC, f));
      assert.deepEqual(hits, []);
    });
  }
  test("the guard itself detects a violation", () => {
    assert.ok(FORBIDDEN[1]![1].test(`import { Pool } from "pg";`));
    assert.ok(FORBIDDEN[0]![1].test("process.env.SUPABASE_SECRET_KEY"));
  });
});
