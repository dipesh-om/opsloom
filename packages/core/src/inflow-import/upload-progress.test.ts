import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { SignedUploadError } from "../storage-upload.ts";
import { uploadSignedWithProgress } from "./upload-progress.ts";

const dto = { url: "https://storage.example/upload", method: "POST", path: "p", fields: { key: "k", "Content-Type": "text/csv" } } as never;
const file = new Blob(["a,b\n1,2\n"], { type: "text/csv" });

class FakeXhr {
  static last: FakeXhr;
  upload: { onprogress: ((e: { loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  responseText = "";
  opened: [string, string] | null = null;
  sent: FormData | null = null;
  aborted = false;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.opened = [method, url];
  }
  send(body: FormData) {
    this.sent = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
}

const real = globalThis.XMLHttpRequest;
beforeEach(() => {
  (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
});
afterEach(() => {
  (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = real;
});

describe("[builder-ui] signed upload with progress", () => {
  test("posts the policy fields first and the file last, reports progress, resolves on 2xx", async () => {
    const seen: number[] = [];
    const p = uploadSignedWithProgress(dto, file, { signal: new AbortController().signal, onProgress: (n) => seen.push(n) });
    const x = FakeXhr.last;
    assert.deepEqual(x.opened, ["POST", "https://storage.example/upload"]);
    assert.deepEqual([...x.sent!.keys()], ["key", "Content-Type", "file"]);
    x.upload.onprogress!({ loaded: 4 });
    x.upload.onprogress!({ loaded: 8 });
    x.status = 204;
    x.onload!();
    await p;
    assert.deepEqual(seen, [4, 8]);
  });

  test("a non-2xx answer is a SignedUploadError with the status and storage code, never the body", async () => {
    const p = uploadSignedWithProgress(dto, file, { signal: new AbortController().signal, onProgress: () => {} });
    const x = FakeXhr.last;
    x.status = 403;
    x.responseText = "<Error><Code>InvalidPolicyDocument</Code><Message>secret</Message></Error>";
    x.onload!();
    await assert.rejects(p, (e: unknown) => e instanceof SignedUploadError && e.status === 403 && e.code === "InvalidPolicyDocument" && !e.message.includes("secret"));
  });

  test("a network error is a SignedUploadError with status 0", async () => {
    const p = uploadSignedWithProgress(dto, file, { signal: new AbortController().signal, onProgress: () => {} });
    FakeXhr.last.onerror!();
    await assert.rejects(p, (e: unknown) => e instanceof SignedUploadError && e.status === 0);
  });

  test("aborting the signal aborts the request itself and rejects with AbortError", async () => {
    const ctl = new AbortController();
    const p = uploadSignedWithProgress(dto, file, { signal: ctl.signal, onProgress: () => {} });
    assert.equal(FakeXhr.last.aborted, false);
    ctl.abort();
    assert.equal(FakeXhr.last.aborted, true, "the XHR was aborted, not just its answer dropped");
    await assert.rejects(p, (e: unknown) => e instanceof DOMException && e.name === "AbortError");
  });

  test("an already aborted signal never opens a request", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const before = FakeXhr.last;
    await assert.rejects(uploadSignedWithProgress(dto, file, { signal: ctl.signal, onProgress: () => {} }), (e: unknown) => e instanceof DOMException && e.name === "AbortError");
    assert.equal(FakeXhr.last, before);
  });

  test("open() throwing is a SignedUploadError and leaves no abort listener behind", async () => {
    const orig = FakeXhr.prototype.open;
    FakeXhr.prototype.open = function () {
      throw new Error("bad url");
    };
    try {
      const ctl = new AbortController();
      let removed = 0;
      const remove = ctl.signal.removeEventListener.bind(ctl.signal);
      ctl.signal.removeEventListener = ((...a: Parameters<typeof remove>) => {
        removed++;
        return remove(...a);
      }) as typeof remove;
      await assert.rejects(uploadSignedWithProgress(dto, file, { signal: ctl.signal, onProgress: () => {} }), (e: unknown) => e instanceof SignedUploadError && e.status === 0);
      assert.equal(removed, 1);
    } finally {
      FakeXhr.prototype.open = orig;
    }
  });
});
