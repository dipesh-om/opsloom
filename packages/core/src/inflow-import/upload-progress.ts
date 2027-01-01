import type { SignedUploadDTO } from "@wb/types";
import { SignedUploadError } from "../storage-upload.ts";

/**
 * `uploadSigned` (packages/core) with byte progress and a real abort: fetch cannot report upload progress, so this sends the same
 * multipart POST (policy fields first, the file last, the policy's Content-Type pinned) through XMLHttpRequest. Resolves on 2xx;
 * throws `SignedUploadError` otherwise; aborting through `signal` rejects with an `AbortError` and the request stops sending.
 */
export function uploadSignedWithProgress(dto: SignedUploadDTO, file: Blob, opts: { signal: AbortSignal; onProgress: (sent: number) => void }): Promise<void> {
  const form = new FormData();
  for (const [name, value] of Object.entries(dto.fields)) form.append(name, value);
  const pinned = dto.fields["Content-Type"];
  form.append("file", pinned !== undefined && pinned !== file.type ? new Blob([file], { type: pinned }) : file, (file as File).name ?? "file");
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    opts.signal.addEventListener("abort", onAbort, { once: true });
    const done = () => opts.signal.removeEventListener("abort", onAbort);
    xhr.upload.onprogress = (e) => opts.onProgress(e.loaded);
    xhr.onload = () => {
      done();
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      reject(new SignedUploadError(xhr.status, /<Code>([A-Za-z0-9]{1,60})<\/Code>/.exec(xhr.responseText ?? "")?.[1]));
    };
    xhr.onerror = () => {
      done();
      reject(new SignedUploadError(0));
    };
    xhr.onabort = () => {
      done();
      reject(new DOMException("Aborted", "AbortError"));
    };
    try {
      xhr.open(dto.method, dto.url);
      xhr.send(form);
    } catch {
      done();
      reject(new SignedUploadError(0));
    }
  });
}
