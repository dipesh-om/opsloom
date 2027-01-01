import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PlatformClient } from "./platform/client.ts";
import { formatFileSize, openStoredFile, saveBlob, uploadFieldFile, type BlobSaveEnv, type FileOpener } from "./files.ts";

const SIGNED = {
  path: "w/t/r/x.txt",
  url: "https://storage.example/bucket",
  fields: { key: "w/t/r/x.txt", policy: "P" },
  method: "POST",
  expiresAt: "2030-01-01T00:00:00.000Z",
};

function fakePlatform(handlers: { post?: (path: string, body: unknown) => unknown; get?: (path: string, query: unknown) => unknown }) {
  const calls: { method: string; path: string; arg: unknown }[] = [];
  const p = {
    post: async (path: string, body: unknown) => {
      calls.push({ method: "POST", path, arg: body });
      return handlers.post?.(path, body);
    },
    get: async (path: string, query: unknown) => {
      calls.push({ method: "GET", path, arg: query });
      return handlers.get?.(path, query);
    },
  } as unknown as PlatformClient;
  return { p, calls };
}

describe("[platform] uploadFieldFile", () => {
  test("asks the table-files upload-url route, POSTs the bytes to the signed policy and returns the stored value", async () => {
    const { p, calls } = fakePlatform({ post: () => SIGNED });
    const posted: { url: string; method: string }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      posted.push({ url, method: String(init.method) });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    try {
      const file = new File(["hello"], "x.txt", { type: "text/plain" });
      const out = await uploadFieldFile(p, "T1", "R1", "C1", file);
      assert.deepEqual(calls, [{ method: "POST", path: "/v1/tables/T1/files/upload-url", arg: { columnId: "C1", rowId: "R1", name: "x.txt", size: 5, mime: "text/plain" } }]);
      assert.deepEqual(posted, [{ url: SIGNED.url, method: "POST" }]);
      assert.deepEqual(out, { path: SIGNED.path, name: "x.txt", size: 5, mime: "text/plain" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a refused upload-url (no create access) rejects and never reaches storage", async () => {
    const { p } = fakePlatform({ post: () => Promise.reject(new Error("forbidden")) });
    const realFetch = globalThis.fetch;
    let hit = false;
    globalThis.fetch = (async () => ((hit = true), new Response(null, { status: 204 }))) as unknown as typeof fetch;
    try {
      await assert.rejects(uploadFieldFile(p, "T1", "R1", "C1", new File(["a"], "a.txt", { type: "text/plain" })), /forbidden/);
      assert.equal(hit, false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("[platform] openStoredFile", () => {
  const where = { tableId: "T1", rowId: "R1", columnId: "C1", path: "w/t/r/x.txt" };
  function opener() {
    const win = { opener: "set" as unknown, location: { href: "" }, closed: false, close() { this.closed = true; } };
    const assigned: string[] = [];
    const o = { open: () => win, location: { assign: (u: string) => assigned.push(u) } } as unknown as FileOpener;
    return { o, win, assigned };
  }

  test("asks the file-cell download route and points the tab it opened at the signed url", async () => {
    const { p, calls } = fakePlatform({ get: () => ({ url: "https://signed.example/x", expiresAt: "z" }) });
    const { o, win } = opener();
    await openStoredFile(p, where, o);
    assert.deepEqual(calls, [{ method: "GET", path: "/v1/tables/T1/rows/R1/files/download-url", arg: { column: "C1", path: "w/t/r/x.txt" } }]);
    assert.equal(win.location.href, "https://signed.example/x");
    assert.equal(win.opener, null);
    assert.equal(win.closed, false);
  });

  test("closes the tab when the platform refuses (not found, no read access)", async () => {
    const { p } = fakePlatform({ get: () => Promise.reject(new Error("not_found")) });
    const { o, win } = opener();
    await openStoredFile(p, where, o);
    assert.equal(win.closed, true);
    assert.equal(win.location.href, "");
  });

  test("navigates the current window when the popup was blocked", async () => {
    const { p } = fakePlatform({ get: () => ({ url: "https://signed.example/y", expiresAt: "z" }) });
    const assigned: string[] = [];
    await openStoredFile(p, where, { open: () => null, location: { assign: (u: string) => assigned.push(u) } } as unknown as FileOpener);
    assert.deepEqual(assigned, ["https://signed.example/y"]);
  });
});

describe("[platform] formatFileSize", () => {
  test("bytes, KB, MB", () => {
    assert.equal(formatFileSize(12), "12 B");
    assert.equal(formatFileSize(2048), "2.0 KB");
    assert.equal(formatFileSize(3 * 1024 * 1024), "3.0 MB");
  });
});

describe("[platform] saveBlob", () => {
  test("clicks a named anchor on a blob URL, removes it, and revokes the URL later", () => {
    const log: string[] = [];
    let revoke: (() => void) | undefined;
    const anchor = { href: "", download: "", click: () => log.push(`click ${anchor.href} ${anchor.download}`), remove: () => log.push("remove") };
    const env: BlobSaveEnv = {
      createObjectURL: () => "blob:x",
      revokeObjectURL: (u) => log.push(`revoke ${u}`),
      createAnchor: () => anchor,
      append: () => log.push("append"),
      later: (fn, ms) => {
        log.push(`later ${ms}`);
        revoke = fn;
      },
    };
    saveBlob(new Blob(["a,b"]), "t.csv", env);
    assert.deepEqual(log, ["append", "click blob:x t.csv", "remove", "later 10000"]);
    revoke?.();
    assert.equal(log.at(-1), "revoke blob:x");
  });
});
