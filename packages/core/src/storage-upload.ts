import type { SignedUploadDTO } from "@wb/types";

/** A failed signed upload. The message never holds the signed address or the response body; `status` is the HTTP status (0: network). */
export class SignedUploadError extends Error {
  readonly status: number;
  /** The storage error code (`InvalidPolicyDocument`, `EntityTooLarge`, ...) when the response was a GCS XML error; never the body. */
  readonly code?: string;
  constructor(status: number, code?: string) {
    super(`The upload failed (HTTP ${status}${code ? `, ${code}` : ""})`);
    this.name = "SignedUploadError";
    this.status = status;
    if (code) this.code = code;
  }
}

/**
 * Uploads `file` with a signed POST policy (`SignedUploadDTO`, from the platform's `upload-url` routes): a multipart POST
 * to `dto.url` with every policy field first and the file last (GCS ignores fields that follow the file part).
 * Resolves on 2xx; throws `SignedUploadError` otherwise.
 */
export async function uploadSigned(dto: SignedUploadDTO, file: Blob, fetchImpl: typeof fetch = fetch): Promise<void> {
  const form = new FormData();
  for (const [name, value] of Object.entries(dto.fields)) form.append(name, value);
  // The file part carries the policy's Content-Type, not whatever the picker reported: the field is what the policy pins, so the part
  // must not disagree with it.
  const pinned = dto.fields["Content-Type"];
  form.append("file", pinned !== undefined && pinned !== file.type ? new Blob([file], { type: pinned }) : file, (file as File).name ?? "file");
  let res: Response;
  try {
    res = await fetchImpl(dto.url, { method: dto.method, body: form });
  } catch {
    throw new SignedUploadError(0);
  }
  if (!res.ok) {
    const code = /<Code>([A-Za-z0-9]{1,60})<\/Code>/.exec(await res.text().catch(() => ""))?.[1];
    throw new SignedUploadError(res.status, code);
  }
}
