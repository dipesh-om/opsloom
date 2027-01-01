// Mock site directory for the Sample Ops forms (all names made up).
//   GET  /directory/postcode?code=100001        → {code, city, region} | 400 bad shape | 404 codes ending 000
//   GET  /directory/suppliers?city=&q=         → {items: [{id, name, city}], total}; city matches exactly (any case), q the name or id
//   POST /directory/licence {licence_no}       → {valid: true, licence_no, holder, valid_until} for 2 letters + 8 digits (spaces and dashes
//                                                ignored), else {valid: false, reason}; numbers ending 0000 are suspended; non-JSON is 400

const KNOWN = {
  100001: { city: 'Northfield', region: 'north' },
  200001: { city: 'Eastbrook', region: 'east' },
  300001: { city: 'Southgate', region: 'south' },
  400001: { city: 'Westport', region: 'west' },
};
// The first digit of a postcode is its region: made-up but stable answers for the rest.
const FALLBACK = { 1: 'Northfield', 2: 'Eastbrook', 3: 'Southgate', 4: 'Westport', 5: 'Midvale', 6: 'Lakeside', 7: 'Hillcrest', 8: 'Rivermouth', 9: 'Farhaven' };
const REGIONS = ['north', 'east', 'south', 'west'];

const SUPPLIERS = [
  { id: 's-nth-01', name: 'Northfield Parts Co', city: 'Northfield' },
  { id: 's-nth-02', name: 'Birch Lane Supplies', city: 'Northfield' },
  { id: 's-nth-03', name: 'Frostline Spares', city: 'Northfield' },
  { id: 's-est-01', name: 'Eastbrook Fixings', city: 'Eastbrook' },
  { id: 's-sth-01', name: 'Southgate Components', city: 'Southgate' },
  { id: 's-sth-02', name: 'Harbour Gate Trading', city: 'Southgate' },
  { id: 's-wst-01', name: 'Westport Industrial', city: 'Westport' },
];

const NAMES = ['ASHA PATEL', 'BRIAN COLE', 'CHEN WEI', 'DIANA ROSS', 'EMEKA OKAFOR', 'FIONA GRANT', 'GAEL MARTIN', 'HANA SATO'];
function hash(text) {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

export default [
  {
    method: 'GET',
    path: '/directory/postcode',
    handle(req) {
      const code = (req.query.get('code') ?? '').trim();
      if (!/^[1-9][0-9]{5}$/.test(code)) return { status: 400, json: { error: 'Postcode must be 6 digits' } };
      if (code.endsWith('000')) return { status: 404, json: { error: 'Postcode not found' } };
      const place = KNOWN[code] ?? { city: FALLBACK[code[0]], region: REGIONS[hash(code) % REGIONS.length] };
      return { json: { code, ...place } };
    },
  },
  {
    method: 'GET',
    path: '/directory/suppliers',
    handle(req) {
      const q = (req.query.get('q') ?? '').trim().toLowerCase();
      const city = (req.query.get('city') ?? '').trim().toLowerCase();
      const items = SUPPLIERS.filter((s) => (!q || s.name.toLowerCase().includes(q) || s.id.includes(q)) && (!city || s.city.toLowerCase() === city));
      return { json: { items, total: items.length } };
    },
  },
  {
    method: 'POST',
    path: '/directory/licence',
    handle(req) {
      if (req.body === null || typeof req.body !== 'object') return { status: 400, json: { valid: false, reason: 'Send JSON' } };
      const number = String(req.body.licence_no ?? '').toUpperCase().replace(/[\s-]/g, '');
      if (!/^[A-Z]{2}[0-9]{8}$/.test(number)) return { json: { valid: false, licence_no: number, reason: 'Licence number not found' } };
      if (number.endsWith('0000')) return { json: { valid: false, licence_no: number, reason: 'Licence is suspended' } };
      const h = hash(number);
      return { json: { valid: true, licence_no: number, holder: NAMES[h % NAMES.length], valid_until: `${2030 + (h % 8)}-0${1 + (h % 9)}-1${h % 10}`, reason: null } };
    },
  },
];
