// Mock Google Sheets API for Track H (the `google_sheets` Inflow connector). All routes live under /google-sheets
// (set GOOGLE_API_BASE to <mocks url>/google-sheets). State is in memory, cleared by POST /google-sheets/_admin/reset.
//
//   GET /google-sheets/v4/spreadsheets/:id                      → {properties: {title}, sheets: [{properties: {title, gridProperties: {rowCount, columnCount}}}]}
//        (rowCount is the GRID size: at least 1,000 like a new Google sheet, and not the number of rows holding data)
//   GET /google-sheets/v4/spreadsheets/:id/values/:range        → {range, majorDimension: 'ROWS', values}; `:range` is
//        `<sheet>!<A1 range>` (URL-encoded, a quoted sheet name is unquoted); trailing empty cells and trailing empty rows
//        are left out like Google does, a range past the data has no `values`; an unknown sheet answers 400 (Google does too).
//   Both need `Authorization: Bearer <access token issued by the OAuth mock>` (at-google-...), otherwise 401 with Google's error body.
//
// The default sheet `Vendors` has 1 header row ['vendor_id', 'name', '', 'name', 'city'] (blank and duplicate headers) and
// 2,345 ragged data rows: row n is [`V0001`.., `Vendor n`, n (every 5th: ''), `alias n`, `City n%10`], every 7th row
// loses its last 2 cells, every 11th keeps only the first cell.
//
// Admin (never logged differently from other routes; POST unless noted):
//   POST /google-sheets/_admin/sheet {title?, name?, rowCount?, values}  replace the data of the sheet (values: array of arrays, header row first; rowCount: grid size)
//   GET  /google-sheets/_admin/stats                          → {valueCalls, metaCalls, unauthorized}
//   POST /google-sheets/_admin/reset                          back to the default Vendors sheet and zero counters

const TOKEN = /^at-google-/;
export const DEFAULT_ROWS = 2345;

function defaultValues() {
  const values = [['vendor_id', 'name', '', 'name', 'city']];
  for (let n = 1; n <= DEFAULT_ROWS; n++) {
    let row = [`V${String(n).padStart(4, '0')}`, `Vendor ${n}`, n % 5 === 0 ? '' : n, `alias ${n}`, `City ${n % 10}`];
    if (n % 11 === 0) row = row.slice(0, 1);
    else if (n % 7 === 0) row = row.slice(0, 3);
    values.push(row);
  }
  return values;
}

const fresh = () => ({ title: 'Vendor master', name: 'Vendors', rowCount: null, values: defaultValues(), valueCalls: 0, metaCalls: 0, unauthorized: 0 });
let state = fresh();

const unauthorized = (req) => {
  if (TOKEN.test((req.headers.authorization ?? '').replace(/^Bearer /, ''))) return null;
  state.unauthorized += 1;
  return { status: 401, json: { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } } };
};

const colNumber = (c) => [...c].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);

const A1 = /^(?<sheet>.+)!(?<c1>[A-Z]+)(?<r1>\d*):(?<c2>[A-Z]+)(?<r2>\d*)$/;

export default [
  {
    method: 'GET',
    path: '/google-sheets/v4/spreadsheets/:id',
    handle(req) {
      const denied = unauthorized(req);
      if (denied) return denied;
      state.metaCalls += 1;
      return { json: { properties: { title: state.title }, sheets: [{ properties: { title: state.name, gridProperties: { rowCount: state.rowCount ?? Math.max(state.values.length, 1000), columnCount: 26 } } }] } };
    },
  },
  {
    method: 'GET',
    path: '/google-sheets/v4/spreadsheets/:id/values/:range',
    handle(req) {
      const denied = unauthorized(req);
      if (denied) return denied;
      state.valueCalls += 1;
      const m = A1.exec(req.params.range);
      if (!m) return { status: 400, json: { error: { code: 400, message: `Unable to parse range: ${req.params.range}`, status: 'INVALID_ARGUMENT' } } };
      const { sheet, c1, r1, c2, r2 } = m.groups;
      const name = /^'.*'$/.test(sheet) ? sheet.slice(1, -1).replaceAll("''", "'") : sheet;
      if (name !== state.name) return { status: 400, json: { error: { code: 400, message: `Unable to parse range: ${req.params.range}`, status: 'INVALID_ARGUMENT' } } };
      const from = colNumber(c1) - 1;
      const to = colNumber(c2);
      const startRow = r1 === '' ? 1 : Number(r1);
      const endRow = r2 === '' ? state.values.length : Math.min(Number(r2), state.values.length);
      const rows = [];
      for (let r = startRow; r <= endRow; r++) rows.push(state.values[r - 1].slice(from, to));
      // trailing empty cells per row and trailing empty rows are omitted
      const trimmed = rows.map((row) => {
        let end = row.length;
        while (end > 0 && (row[end - 1] === '' || row[end - 1] === null)) end--;
        return row.slice(0, end);
      });
      while (trimmed.length > 0 && trimmed[trimmed.length - 1].length === 0) trimmed.pop();
      const range = `${sheet}!${c1}${startRow}:${c2}${endRow}`;
      return { json: trimmed.length === 0 ? { range, majorDimension: 'ROWS' } : { range, majorDimension: 'ROWS', values: trimmed } };
    },
  },
  {
    method: 'POST',
    path: '/google-sheets/_admin/sheet',
    handle(req) {
      const b = req.body;
      if (!b || !Array.isArray(b.values) || !b.values.every(Array.isArray)) return { status: 400, json: { error: 'values must be an array of arrays' } };
      state.values = b.values;
      if (typeof b.name === 'string') state.name = b.name;
      if (typeof b.title === 'string') state.title = b.title;
      state.rowCount = Number.isInteger(b.rowCount) ? b.rowCount : null;
      return { json: { rows: b.values.length, name: state.name } };
    },
  },
  { method: 'GET', path: '/google-sheets/_admin/stats', handle: () => ({ json: { valueCalls: state.valueCalls, metaCalls: state.metaCalls, unauthorized: state.unauthorized } }) },
  {
    method: 'POST',
    path: '/google-sheets/_admin/reset',
    handle() {
      state = fresh();
      return { json: { ok: true } };
    },
  },
];
