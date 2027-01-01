// Mock PAN check (port of main:apps/ops/src/app/api/mock/pan-verify/route.ts, same rules).
// POST /pan-verify {pan} → {valid: true, pan, name, category, reason: null} for ABCPE1234F-shaped PANs (the 4th letter
// is the holder category), else {valid: false, pan, reason}; a non-JSON body is 400.

const CATEGORY = { P: 'Individual', C: 'Company', H: 'HUF', F: 'Firm', T: 'Trust' };

export default [
  {
    method: 'POST',
    path: '/pan-verify',
    handle(req) {
      if (req.body === null || typeof req.body !== 'object') return { status: 400, json: { valid: false, reason: 'Send JSON' } };
      const pan = String(req.body.pan ?? '').toUpperCase().trim();
      if (!/^[A-Z]{3}[PCHFT][A-Z][0-9]{4}[A-Z]$/.test(pan)) return { json: { valid: false, pan, reason: 'Invalid PAN' } };
      return { json: { valid: true, pan, name: `${pan[4]}. HOLDER`, category: CATEGORY[pan[3]], reason: null } };
    },
  },
];
