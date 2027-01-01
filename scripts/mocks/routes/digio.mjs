// Mock Digio e-sign (CE-I3). Basic auth (client id : secret), never validated beyond shape.
//   POST /digio/v2/client/document/uploadpdf {signers: [{identifier, name}], file_name, file_data(base64)}
//                                            → {id: DID000001…, agreement_status: 'requested', signing_parties}
//   GET  /digio/v2/client/document/:id      → the document with agreement_status requested|completed|rejected
//   GET  /digio/v2/client/document/download?document_id= → 200 PDF bytes (base64 in JSON) once completed, else 409
//   POST /digio/_admin/sign/:id | /digio/_admin/reject/:id | /digio/_admin/reset   (test control, no auth)
const state = { seq: 0, docs: new Map() };
const reset = () => {
  state.seq = 0;
  state.docs = new Map();
};
const basic = (req) => /^Basic\s+\S+$/.test(req.headers.authorization ?? '');
const unauthorized = { status: 401, json: { code: 'UNAUTHORIZED', message: 'invalid credentials' } };
const view = ({ file_data, ...d }) => d;
const set = (id, status) => {
  const d = state.docs.get(id);
  if (!d) return { status: 404, json: { error: 'not found' } };
  if (d.agreement_status !== 'requested') return { status: 409, json: { code: 'ALREADY_FINAL', message: `document is ${d.agreement_status}` } };
  d.agreement_status = status;
  for (const p of d.signing_parties) p.status = status === 'completed' ? 'signed' : status;
  return { json: view(d) };
};

const routes = [
  {
    method: 'POST',
    path: '/digio/v2/client/document/uploadpdf',
    handle(req) {
      if (!basic(req)) return unauthorized;
      const { signers, file_name, file_data } = req.body ?? {};
      if (!Array.isArray(signers) || signers.length === 0 || signers.some((s) => !s || typeof s.identifier !== 'string' || !s.identifier)) return { status: 400, json: { code: 'BAD_REQUEST', message: 'signers required' } };
      if (typeof file_name !== 'string' || typeof file_data !== 'string' || !file_data) return { status: 400, json: { code: 'BAD_REQUEST', message: 'file_name and file_data required' } };
      const id = `DID${String(++state.seq).padStart(6, '0')}`;
      const doc = { id, file_name, agreement_status: 'requested', signing_parties: signers.map((s) => ({ identifier: s.identifier, name: s.name ?? null, status: 'requested' })), file_data };
      state.docs.set(id, doc);
      return { json: view(doc) };
    },
  },
  {
    method: 'GET',
    path: '/digio/v2/client/document/download',
    handle(req) {
      if (!basic(req)) return unauthorized;
      const d = state.docs.get(req.query.get('document_id') ?? '');
      if (!d) return { status: 404, json: { error: 'not found' } };
      if (d.agreement_status !== 'completed') return { status: 409, json: { code: 'NOT_SIGNED', message: 'document is not completed' } };
      return { json: { id: d.id, file_name: d.file_name, file_data: d.file_data } };
    },
  },
  {
    method: 'GET',
    path: '/digio/v2/client/document/:id',
    handle(req) {
      if (!basic(req)) return unauthorized;
      const d = state.docs.get(req.params.id);
      return d ? { json: view(d) } : { status: 404, json: { error: 'not found' } };
    },
  },
  { method: 'POST', path: '/digio/_admin/sign/:id', handle: (req) => set(req.params.id, 'completed') },
  { method: 'POST', path: '/digio/_admin/reject/:id', handle: (req) => set(req.params.id, 'rejected') },
  { method: 'POST', path: '/digio/_admin/reset', handle: () => (reset(), { json: { ok: true } }) },
];

// credentials never appear in the /__mock/requests log
export default routes.map((r) => ({ ...r, redact: true }));
