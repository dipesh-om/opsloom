// Mock in-house odometer OCR service (CE-I4). No real vendor call.
//   POST /api/odometer/extract  Bearer inv_…; multipart/form-data: image (file; jpeg|png|webp), lastKnownKm? (integer ≥ 0)
//                               → 200 {odometer_km: number|null, confidence: 0..1, needsReview: boolean}
//   The mock does not read pixels: it "reads" a marker inside the image bytes, `ODO=<km>` and optionally `CONF=<0..1>`
//   (default 0.9). No marker → {odometer_km: null, confidence: 0.1, needsReview: true}.
//   needsReview when confidence < 0.8, the reading is below lastKnownKm, or it is more than 5000 km above it.
//   Bytes only: a JSON body (e.g. an image URL) is refused with 415.
//   GET  /api/odometer/_admin/calls   → [{bytes, contentType, lastKnownKm}] (never the bytes or the key; `bytes` is approximate:
//                               the server decodes the body as text, so non-UTF-8 bytes count more than once)
//   POST /api/odometer/_admin/reset
const state = { calls: [] };
const MAX_JUMP_KM = 5000;
const MIN_CONFIDENCE = 0.8;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const key = (req) => /^Bearer\s+inv_\S{8,}$/.test(req.headers.authorization ?? '');

/** The parts of a multipart body already decoded as text: [{name, type, content}]. Only ASCII markers survive, which is all the mock needs. */
function parts(req) {
  const m = /^multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(req.headers['content-type'] ?? '');
  if (!m) return null;
  const boundary = `--${m[1] ?? m[2]}`;
  const out = [];
  for (const raw of req.rawBody.split(boundary).slice(1)) {
    if (raw.startsWith('--')) break;
    const at = raw.indexOf('\r\n\r\n');
    if (at < 0) continue;
    const head = raw.slice(0, at);
    const name = /(?:^|[;\s])name="([^"]*)"/i.exec(head)?.[1];
    if (!name) continue;
    out.push({ name, type: (/content-type:\s*([^\r\n;]+)/i.exec(head)?.[1] ?? '').trim().toLowerCase(), content: raw.slice(at + 4).replace(/\r\n$/, '') });
  }
  return out;
}

const routes = [
  {
    method: 'POST',
    path: '/api/odometer/extract',
    handle(req) {
      if (!key(req)) return { status: 401, json: { error: 'unauthorized' } };
      const all = parts(req);
      if (!all) return { status: 415, json: { error: 'multipart/form-data with the image bytes is required' } };
      const image = all.find((p) => p.name === 'image');
      if (!image) return { status: 400, json: { error: 'image part is required' } };
      if (!IMAGE_TYPES.has(image.type)) return { status: 415, json: { error: 'image must be jpeg, png or webp' } };
      const rawKm = all.find((p) => p.name === 'lastKnownKm')?.content;
      if (rawKm !== undefined && !/^\d{1,9}$/.test(rawKm)) return { status: 400, json: { error: 'lastKnownKm must be a non-negative integer' } };
      const lastKnownKm = rawKm === undefined ? null : Number(rawKm);
      state.calls.push({ bytes: Buffer.byteLength(image.content), contentType: image.type, lastKnownKm });
      const odo = /ODO=(\d{1,9})/.exec(image.content)?.[1];
      if (odo === undefined) return { json: { odometer_km: null, confidence: 0.1, needsReview: true } };
      const rawConf = /CONF=(\S*)/.exec(image.content)?.[1];
      if (rawConf !== undefined && !/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(rawConf)) return { status: 400, json: { error: 'CONF marker must be a number from 0 to 1' } };
      const confidence = rawConf === undefined ? 0.9 : Number(rawConf);
      const km = Number(odo);
      const implausible = lastKnownKm !== null && (km < lastKnownKm || km - lastKnownKm > MAX_JUMP_KM);
      return { json: { odometer_km: km, confidence, needsReview: confidence < MIN_CONFIDENCE || implausible } };
    },
  },
  { method: 'GET', path: '/api/odometer/_admin/calls', handle: () => ({ json: { items: state.calls.map((c) => ({ ...c })) } }) },
  { method: 'POST', path: '/api/odometer/_admin/reset', handle: () => ((state.calls = []), { json: { ok: true } }) },
];

// the key and the image never appear in the /__mock/requests log
export default routes.map((r) => ({ ...r, redact: true }));
