import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { adminOrigin, localMailHint, safeRedirectUrl, signedInTarget, requirePublicUrls, unsetPublicUrls } from "./urls.ts";

describe("[security] safe redirect urls", () => {
  const B = "http://127.0.0.1:3001";
  const O = "http://127.0.0.1:3002";
  const allowed = [B, O];

  test("relative paths stay on the current origin", () => {
    assert.equal(safeRedirectUrl("/w/abc", B, allowed), `${B}/w/abc`);
    assert.equal(safeRedirectUrl(null, B, allowed), `${B}/`);
    assert.equal(safeRedirectUrl("", O, allowed, "/x"), `${O}/x`);
  });

  test("absolute URLs to the other app are allowed", () => {
    assert.equal(safeRedirectUrl(`${O}/invite/tok`, B, allowed), `${O}/invite/tok`);
  });

  test("foreign or protocol-relative targets fall back", () => {
    assert.equal(safeRedirectUrl("https://evil.com/x", B, allowed), `${B}/`);
    assert.equal(safeRedirectUrl("//evil.com/x", B, allowed), `${B}/`);
    assert.equal(safeRedirectUrl("/\\evil.com", B, allowed), `${B}/`);
    assert.equal(safeRedirectUrl("javascript:alert(1)", B, allowed), `${B}/`);
    assert.equal(safeRedirectUrl("http://127.0.0.1:3003/", B, allowed), `${B}/`);
  });
});

describe("[security] signedInTarget and control characters", () => {
  const O = ["http://127.0.0.1:3001", "http://127.0.0.1:3002"];
  test("same-origin paths and app origins pass", () => {
    assert.equal(signedInTarget("/w/x?a=1", O), "/w/x?a=1");
    assert.equal(signedInTarget("http://127.0.0.1:3002/w/x", O), "http://127.0.0.1:3002/w/x");
  });
  test("tab, newline, CR, backslash and protocol-relative targets are rejected", () => {
    for (const evil of ["/\t/evil.example", "/\n/evil.example", "/\r/evil.example", "/\\evil.example", "//evil.example", "/a\\b", "https://evil.example", "javascript:alert(1)", "", null, undefined]) {
      assert.equal(signedInTarget(evil as string | null | undefined, O), null, JSON.stringify(evil));
    }
  });
  test("safeRedirectUrl also falls back on control characters", () => {
    assert.equal(safeRedirectUrl("/\t/evil.example", "http://127.0.0.1:3001", O), "http://127.0.0.1:3001/");
    assert.equal(safeRedirectUrl("/\n/evil.example", "http://127.0.0.1:3001", O), "http://127.0.0.1:3001/");
  });
});

describe("[security] admin console origin", () => {
  test("the admin origin is an allowed redirect origin", () => {
    assert.equal(safeRedirectUrl("http://127.0.0.1:3005/workspaces", "http://127.0.0.1:3002"), "http://127.0.0.1:3005/workspaces");
  });
});

describe("[platform] public urls in a production build", () => {
  const ok = { NEXT_PUBLIC_PLATFORM_URL: "https://api.example.com", NEXT_PUBLIC_BUILDER_URL: "https://builder.example.com" };
  const names = ["NEXT_PUBLIC_PLATFORM_URL", "NEXT_PUBLIC_BUILDER_URL"];

  test("names the variables that are unset, empty, not a URL or point at this machine", () => {
    assert.deepEqual(unsetPublicUrls(ok, names), []);
    assert.deepEqual(unsetPublicUrls({ ...ok, NEXT_PUBLIC_BUILDER_URL: undefined }, names), ["NEXT_PUBLIC_BUILDER_URL"]);
    assert.deepEqual(unsetPublicUrls({ ...ok, NEXT_PUBLIC_BUILDER_URL: "" }, names), ["NEXT_PUBLIC_BUILDER_URL"]);
    assert.deepEqual(unsetPublicUrls({ ...ok, NEXT_PUBLIC_BUILDER_URL: "builder" }, names), ["NEXT_PUBLIC_BUILDER_URL"]);
    for (const host of ["http://127.0.0.1:3001", "http://127.0.0.2:3001", "http://localhost:3001", "http://localhost.:3001", "http://app.localhost:3001", "http://[::1]:3001", "http://[::ffff:127.0.0.1]:3001", "http://0.0.0.0:3001"]) {
      assert.deepEqual(unsetPublicUrls({ ...ok, NEXT_PUBLIC_PLATFORM_URL: host }, names), ["NEXT_PUBLIC_PLATFORM_URL"], host);
    }
  });
});

describe("[platform] release build check", () => {
  const local = { NEXT_PUBLIC_PLATFORM_URL: "http://127.0.0.1:3003", NEXT_PUBLIC_BUILDER_URL: "http://127.0.0.1:3001", NEXT_PUBLIC_OPS_URL: "http://127.0.0.1:3002" };
  const public_ = { NEXT_PUBLIC_PLATFORM_URL: "https://api.example.com", NEXT_PUBLIC_BUILDER_URL: "https://b.example.com", NEXT_PUBLIC_OPS_URL: "https://o.example.com", NEXT_PUBLIC_ADMIN_URL: "https://a.example.com" };

  test("a check build (no WB_RELEASE_BUILD) and next typegen pass with local or missing URLs", () => {
    assert.doesNotThrow(() => requirePublicUrls("ops", local, ["next", "build"]));
    assert.doesNotThrow(() => requirePublicUrls("ops", {}, ["next", "build"]));
    assert.doesNotThrow(() => requirePublicUrls("ops", { ...local, WB_RELEASE_BUILD: "1" }, ["next", "typegen"]));
  });

  test("a release build names every unset or local variable, and passes with the four public URLs", () => {
    assert.throws(() => requirePublicUrls("ops", { ...local, WB_RELEASE_BUILD: "1" }, ["next", "build"]), /NEXT_PUBLIC_PLATFORM_URL, NEXT_PUBLIC_BUILDER_URL, NEXT_PUBLIC_OPS_URL, NEXT_PUBLIC_ADMIN_URL/);
    assert.throws(() => requirePublicUrls("ops", { ...public_, NEXT_PUBLIC_ADMIN_URL: undefined, WB_RELEASE_BUILD: "1" }, ["next", "build"]), /NEXT_PUBLIC_ADMIN_URL/);
    assert.doesNotThrow(() => requirePublicUrls("ops", { ...public_, WB_RELEASE_BUILD: "1" }, ["next", "build"]));
  });
});

describe("[platform] dev-only local hints", () => {
  test("the Mailpit hint is empty in production and names the local catcher elsewhere", () => {
    assert.equal(localMailHint("production"), "");
    assert.match(localMailHint("development"), /Mailpit at http:\/\/127\.0\.0\.1:55324/);
    assert.match(localMailHint("test"), /Mailpit/);
  });

  test("the admin console origin has no local default in production (the switcher then shows no link)", () => {
    const saved = { url: process.env.NEXT_PUBLIC_ADMIN_URL, env: process.env.NODE_ENV };
    const set = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
    try {
      set("NEXT_PUBLIC_ADMIN_URL", undefined);
      set("NODE_ENV", "production");
      assert.equal(adminOrigin(), "");
      set("NEXT_PUBLIC_ADMIN_URL", "https://admin.example.com/");
      assert.equal(adminOrigin(), "https://admin.example.com");
      set("NEXT_PUBLIC_ADMIN_URL", undefined);
      set("NODE_ENV", "development");
      assert.equal(adminOrigin(), "http://127.0.0.1:3005");
    } finally {
      set("NEXT_PUBLIC_ADMIN_URL", saved.url);
      set("NODE_ENV", saved.env);
    }
  });
});
