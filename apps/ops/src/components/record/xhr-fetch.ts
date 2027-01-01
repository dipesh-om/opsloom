/**
 * A `fetch`-shaped upload for `uploadSigned`: `fetch` cannot report upload progress, XMLHttpRequest can. Resolves with the
 * response's status and text; rejects on a network error or when `signal` aborts (the caller tells those apart by
 * `signal.aborted`).
 */
export function xhrFetch(onProgress: (fraction: number) => void, signal: AbortSignal): typeof fetch {
  return (input, init) =>
    new Promise<Response>((resolve, reject) => {
      if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
      const xhr = new XMLHttpRequest();
      xhr.open(init?.method ?? "POST", String(input));
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
      };
      xhr.onload = () => {
        try {
          resolve(new Response(xhr.responseText === "" ? null : xhr.responseText, { status: xhr.status }));
        } catch {
          reject(new TypeError("Unusable response")); // a status outside 200-599 (0) cannot be a Response; an unsettled promise would hang the upload
        }
      };
      xhr.onerror = () => reject(new TypeError("Network error"));
      xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
      xhr.send(init?.body as XMLHttpRequestBodyInit);
    });
}
