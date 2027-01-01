// Signed webhook delivery for the payment mocks (Track H Task 7). The mock plays the PROVIDER: it signs with the secret the test
// hands it (the sender-side secret; this repo never stores or prints one) and either returns the bytes + headers for the caller to
// send (supertest has no real port) or, with `url`, POSTs them there itself and returns the response.
//
// Common request body of POST /__mock/<provider>/deliver:
//   secret            the key to sign with (required)
//   raw               a string: send exactly these bytes instead of the generated JSON body
//   payload           an object: use it as the JSON body instead of the generated one
//   tamper            'body' | 'signature' | 'timestamp': the signature is computed first, then ONE thing is changed
//   headers           extra headers (a value of null removes a header)
//   signedOver        sign this string instead of the bytes that are sent (a signature that does not cover the body)
//   url               POST the delivery there and answer {status, body}
import { createHmac } from 'node:crypto';

/** Flips one byte inside the body: still ASCII, still valid JSON when the original was. */
export function flipBodyByte(raw) {
  const b = Buffer.from(raw);
  const i = b.indexOf(0x65); // the first 'e'
  b[i < 0 ? 0 : i] = b[i < 0 ? 0 : i] ^ 0x20;
  return b;
}

/** Flips the first character of a signature, staying inside its alphabet (hex stays hex, base64 stays base64). */
export function flipSignature(sig) {
  if (/^[0-9a-f]+$/.test(sig)) return (parseInt(sig[0], 16) ^ 1).toString(16) + sig.slice(1);
  return (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
}

export const hmac = (secret, data, encoding) => createHmac('sha256', secret).update(data).digest(encoding);

export async function send(url, rawBody, headers) {
  const res = await fetch(url, { method: 'POST', headers, body: rawBody });
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { json: { status: res.status, body, retryAfter: res.headers.get('retry-after') } };
}

export function finishHeaders(headers, extra) {
  const out = { ...headers };
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v === null) delete out[k.toLowerCase()];
    else out[k.toLowerCase()] = String(v);
  }
  return out;
}

export async function respond(b, rawBody, headers) {
  const h = finishHeaders(headers, b.headers);
  if (typeof b.url === 'string') return send(b.url, rawBody, h);
  return { json: { rawBody: rawBody.toString('utf8'), headers: h } };
}
