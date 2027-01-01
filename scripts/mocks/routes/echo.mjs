// Minimal echo endpoints for the integrations executor int tests (Track O Task 14).
//   GET|POST /echo                 reflects {method, path, query, headers, body}
//   GET /echo/html                 200 text/html (not JSON)
//   GET /echo/empty                200, empty body
//   GET /echo/big                  200, 1.2 MB (over the 1 MB response cap)
//   GET /echo/redirect             302 to /echo on the same host, query kept
//   GET /echo/redirect-other-host  302 to the same server under another host name (localhost)
//   GET /echo/fail                 500 whose JSON error text contains the x-api-key header and the query string

const reflect = (req) => ({ json: { method: req.method, path: req.path, query: Object.fromEntries(req.query), headers: req.headers, body: req.body } });

export default [
  { method: 'GET', path: '/echo', handle: reflect },
  { method: 'POST', path: '/echo', handle: reflect },
  { method: 'GET', path: '/echo/html', handle: () => ({ headers: { 'content-type': 'text/html; charset=utf-8' }, text: '<html><body>maintenance</body></html>' }) },
  { method: 'GET', path: '/echo/empty', handle: () => ({ text: '' }) },
  { method: 'GET', path: '/echo/big', handle: () => ({ text: 'x'.repeat(1200 * 1024) }) },
  {
    method: 'GET',
    path: '/echo/redirect',
    handle: (req) => ({ status: 302, headers: { location: `/echo?${req.query.toString()}` }, text: '' }),
  },
  {
    method: 'GET',
    path: '/echo/redirect-other-host',
    handle: (req) => {
      const port = (req.headers.host ?? '').split(':')[1] ?? '80';
      return { status: 302, headers: { location: `http://localhost:${port}/echo?${req.query.toString()}` }, text: '' };
    },
  },
  {
    method: 'GET',
    path: '/echo/fail',
    handle: (req) => ({ status: 500, json: { error: `rejected key ${req.headers['x-api-key'] ?? ''} ?${req.query.toString()}` } }),
  },
];
