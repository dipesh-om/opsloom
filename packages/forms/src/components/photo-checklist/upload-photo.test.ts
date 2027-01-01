import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { RetryAfterError } from "./upload-queue.ts";
import { uploadPhoto } from "./upload-photo.ts";

const target = { tableId: "t", rowId: "r", columnId: "c" };
const file = { name: "a.jpg", size: 3, type: "image/jpeg" } as unknown as File;
const platformThatThrows = (e: unknown) => ({ post: async () => Promise.reject(e) }) as never;

describe("[ops-ui] photo upload: rate limit", () => {
  test("a 429 on the upload-url request becomes a RetryAfterError with the server's Retry-After (kept to 10 s)", async () => {
    const err = new PlatformHttpError(429, "rate_limited", "Too many requests", { retryAfterSeconds: 2 });
    await assert.rejects(uploadPhoto(platformThatThrows(err), target, file, new AbortController().signal), (e: unknown) => e instanceof RetryAfterError && e.retryAfterMs === 2000 && e.message === "Too many requests");
    const slow = new PlatformHttpError(429, "rate_limited", "Too many requests", { retryAfterSeconds: 120 });
    await assert.rejects(uploadPhoto(platformThatThrows(slow), target, file, new AbortController().signal), (e: unknown) => e instanceof RetryAfterError && e.retryAfterMs === 10_000);
  });
  test("any other refusal stays a plain failure (no retry)", async () => {
    const err = new PlatformHttpError(403, "forbidden", "Not allowed");
    await assert.rejects(uploadPhoto(platformThatThrows(err), target, file, new AbortController().signal), (e: unknown) => e instanceof Error && !(e instanceof RetryAfterError) && e.message === "Not allowed");
  });
});
