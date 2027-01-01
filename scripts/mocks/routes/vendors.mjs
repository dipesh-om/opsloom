// Mock fleet-partner search (port of main:apps/ops/src/app/api/mock/vendors/route.ts, the same ten vendors).
// GET /vendors?q=&city= → {items: [{id, name, city, rating}], total}; q matches the name (case-insensitive) or the id,
// city matches exactly (case-insensitive).

const VENDORS = [
  { id: 'v-blr-01', name: 'Namma Fleet', city: 'Bengaluru', rating: 4.6 },
  { id: 'v-blr-02', name: 'Garden City Cabs', city: 'Bengaluru', rating: 4.2 },
  { id: 'v-blr-03', name: 'Silk Board Riders', city: 'Bengaluru', rating: 3.9 },
  { id: 'v-mum-01', name: 'Marine Drive Motors', city: 'Mumbai', rating: 4.4 },
  { id: 'v-mum-02', name: 'Harbour Line Fleet', city: 'Mumbai', rating: 4.0 },
  { id: 'v-del-01', name: 'Capital Wheels', city: 'New Delhi', rating: 4.3 },
  { id: 'v-hyd-01', name: 'Charminar Carriers', city: 'Hyderabad', rating: 4.1 },
  { id: 'v-pun-01', name: 'Deccan Drive', city: 'Pune', rating: 4.5 },
  { id: 'v-che-01', name: 'Marina Mobility', city: 'Chennai', rating: 4.2 },
  { id: 'v-kol-01', name: 'Howrah Haulers', city: 'Kolkata', rating: 3.8 },
];

export default [
  {
    method: 'GET',
    path: '/vendors',
    handle(req) {
      const q = (req.query.get('q') ?? '').trim().toLowerCase();
      const city = (req.query.get('city') ?? '').trim().toLowerCase();
      const items = VENDORS.filter((v) => (!q || v.name.toLowerCase().includes(q) || v.id.includes(q)) && (!city || v.city.toLowerCase() === city));
      return { json: { items, total: items.length } };
    },
  },
];
