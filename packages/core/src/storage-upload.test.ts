import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { SignedUploadDTO } from "@wb/types";
import { SignedUploadError, uploadSigned } from "./storage-upload.ts";

const dto: SignedUploadDTO = {
  path: "w/t/r/x.txt",
  url: "https://storage.example/bucket",
  fields: { key: "w/t/r/x.txt", "Content-Type": "text/plain", policy: "P", "x-goog-signature": "S" },
  method: "POST",
  expiresAt: "2030-01-01T00:00:00.000Z",
};

describe("[platform] uploadSigned", () => {
  test("POSTs multipart to the policy url with the fields first and the file last", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await uploadSigned(dto, new Blob(["hello"], { type: "text/plain" }), f);
    assert.equal(seen?.url, dto.url);
    assert.equal(seen?.init.method, "POST");
    const form = seen?.init.body as FormData;
    const names = [...form.keys()];
    assert.deepEqual(names, [...Object.keys(dto.fields), "file"]);
    assert.equal(form.get("policy"), "P");
    assert.equal(await (form.get("file") as Blob).text(), "hello");
  });

  test("a non-2xx answer throws SignedUploadError with the status and no address in the message", async () => {
    const f = (async () => new Response("<Error>secret-body</Error>", { status: 403 })) as unknown as typeof fetch;
    await assert.rejects(uploadSigned(dto, new Blob(["x"]), f), (e: unknown) => {
      assert.ok(e instanceof SignedUploadError);
      assert.equal(e.status, 403);
      assert.doesNotMatch(e.message, /secret-body|storage\.example/);
      return true;
    });
  });

  test("a network failure is status 0", async () => {
    const f = (async () => {
      throw new TypeError("fetch failed https://storage.example/bucket?sig=1");
    }) as unknown as typeof fetch;
    await assert.rejects(uploadSigned(dto, new Blob(["x"]), f), (e: unknown) => e instanceof SignedUploadError && e.status === 0 && !/sig=1/.test(e.message));
  });

  test("sends the create-only precondition field when the policy has it", async () => {
    const withGen: SignedUploadDTO = { ...dto, fields: { ...dto.fields, "x-goog-if-generation-match": "0" } };
    let body: FormData | undefined;
    const f = (async (_u: string, init: RequestInit) => {
      body = init.body as FormData;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await uploadSigned(withGen, new Blob(["x"]), f);
    assert.equal(body?.get("x-goog-if-generation-match"), "0");
  });

  test("the file part carries the policy's Content-Type, whatever the Blob says", async () => {
    let form: FormData | undefined;
    const f = (async (_u: string, init: RequestInit) => {
      form = init.body as FormData;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await uploadSigned(dto, new Blob(["x"], { type: "application/octet-stream" }), f);
    assert.equal((form?.get("file") as Blob).type, "text/plain");
    assert.equal(form?.get("Content-Type"), "text/plain");
  });

  test("a GCS XML error surfaces its Code (not the body, not the url)", async () => {
    const xml = "<Error><Code>InvalidPolicyDocument</Code><Message>Invalid argument.</Message><Details>secret-ish</Details></Error>";
    const f = (async () => new Response(xml, { status: 400 })) as unknown as typeof fetch;
    await assert.rejects(uploadSigned(dto, new Blob(["x"]), f), (e: unknown) => {
      const err = e as SignedUploadError;
      return err.status === 400 && err.code === "InvalidPolicyDocument" && !err.message.includes("secret") && !err.message.includes(dto.url);
    });
  });
});
