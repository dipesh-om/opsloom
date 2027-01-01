// Mock driving-licence check (port of main:apps/ops/src/app/api/mock/dl-verify/route.ts, same data and rules).
// POST /dl-verify {dl_number, dob?} → {valid: true, name, valid_until, …} for 2 letters + 13 digits (spaces and dashes
// ignored), else {valid: false, reason}; numbers ending 0000000 are suspended; a non-JSON body is 400.

const NAMES = ['RAVI KUMAR', 'PRIYA NAIR', 'ARJUN SINGH', 'MEERA IYER', 'SURESH REDDY', 'ANITA DAS', 'FAROOQ KHAN', 'LATA JOSHI'];

function hash(text) {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

export default [
  {
    method: 'POST',
    path: '/dl-verify',
    handle(req) {
      if (req.body === null || typeof req.body !== 'object') return { status: 400, json: { valid: false, reason: 'Send JSON' } };
      const number = String(req.body.dl_number ?? '').toUpperCase().replace(/[\s-]/g, '');
      if (!/^[A-Z]{2}[0-9]{13}$/.test(number)) return { json: { valid: false, dl_number: number, reason: 'Licence number not found' } };
      if (number.endsWith('0000000')) return { json: { valid: false, dl_number: number, reason: 'Licence is suspended' } };
      const h = hash(number);
      const issued = 2005 + (h % 15);
      return {
        json: {
          valid: true,
          dl_number: number,
          name: NAMES[h % NAMES.length],
          dob: typeof req.body.dob === 'string' && req.body.dob ? req.body.dob : null,
          state_code: number.slice(0, 2),
          issued_on: `${issued}-0${1 + (h % 9)}-1${h % 10}`,
          valid_until: `${issued + 20}-0${1 + (h % 9)}-1${h % 10}`,
          vehicle_classes: h % 2 ? ['MCWG', 'LMV'] : ['LMV'],
          reason: null,
        },
      };
    },
  },
];
