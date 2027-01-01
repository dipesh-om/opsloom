// Mock PIN-code lookup (port of main:apps/ops/src/app/api/mock/pincode/route.ts, same data and rules).
// GET /pincode?pin=560001 → {pin, city, district, state, country} | 400 bad shape | 404 PINs ending 000.

const KNOWN = {
  '110001': { city: 'New Delhi', district: 'Central Delhi', state: 'Delhi' },
  '400001': { city: 'Mumbai', district: 'Mumbai', state: 'Maharashtra' },
  '411001': { city: 'Pune', district: 'Pune', state: 'Maharashtra' },
  '500001': { city: 'Hyderabad', district: 'Hyderabad', state: 'Telangana' },
  '560001': { city: 'Bengaluru', district: 'Bengaluru Urban', state: 'Karnataka' },
  '600001': { city: 'Chennai', district: 'Chennai', state: 'Tamil Nadu' },
  '700001': { city: 'Kolkata', district: 'Kolkata', state: 'West Bengal' },
};

// The first digit of an Indian PIN code is its region: made-up but stable answers for the rest.
const REGIONS = {
  '1': { city: 'Chandigarh', state: 'Punjab' },
  '2': { city: 'Lucknow', state: 'Uttar Pradesh' },
  '3': { city: 'Jaipur', state: 'Rajasthan' },
  '4': { city: 'Nagpur', state: 'Maharashtra' },
  '5': { city: 'Mysuru', state: 'Karnataka' },
  '6': { city: 'Kochi', state: 'Kerala' },
  '7': { city: 'Bhubaneswar', state: 'Odisha' },
  '8': { city: 'Patna', state: 'Bihar' },
  '9': { city: 'Port Blair', state: 'Andaman and Nicobar Islands' },
};

export default [
  {
    method: 'GET',
    path: '/pincode',
    handle(req) {
      const pin = (req.query.get('pin') ?? '').trim();
      if (!/^[1-9][0-9]{5}$/.test(pin)) return { status: 400, json: { error: 'PIN code must be 6 digits' } };
      if (pin.endsWith('000')) return { status: 404, json: { error: 'PIN code not found' } };
      const region = REGIONS[pin[0]];
      const place = KNOWN[pin] ?? { city: region.city, district: `${region.city} ${pin.slice(1, 3)}`, state: region.state };
      return { json: { pin, ...place, country: 'India' } };
    },
  },
];
