// What the core seed (core/index.mjs, core/data.mjs) needs from the wire: the mocks base URL, the two mock connector operations and the
// bodies of a workflow transition and its access. Neutral names only; the old demo parts re-use these so that there is one copy.
// Pure: no I/O.

/** MOCKS_URL when set (e.g. a public HTTPS mock), else http://127.0.0.1:$MOCKS_PORT (default 3004). */
export const baseUrl = (env = process.env) => (env.MOCKS_URL || `http://127.0.0.1:${env.MOCKS_PORT || 3004}`).replace(/\/$/, '');

const str = (key, label, required = false) => ({ key, label, type: 'string', required });
const text = (title) => ({ type: 'string', 'x-wb-type': 'text', title });
const obj = (properties) => ({ type: 'object', 'x-wb-type': 'object', properties });
const validOk = (field) => ({ '==': [{ var: `body.${field}` }, true] });

const op = (key, name, description, method, path, extra) => ({
  key, name, description, method, path, query: {}, headers: {}, body: null, inputs: [], outputMapping: {}, outputSchema: null,
  successCondition: null, errorMessage: null, readOnly: false, idempotent: false, ...extra,
});

/** The two operations of the `mock` connector (scripts/mocks routes /pincode and /dl-verify). */
export const MOCK_OPERATIONS = Object.freeze([
  op('pincode', 'PIN code lookup', 'City, district and state of an Indian PIN code (404 for PINs ending 000).', 'GET', '/pincode', {
    query: { pin: '{{inputs.pin}}' },
    inputs: [str('pin', 'PIN code', true)],
    outputMapping: { pin: '$.pin', city: '$.city', district: '$.district', state: '$.state' },
    outputSchema: obj({ pin: text('PIN code'), city: text('City'), district: text('District'), state: text('State') }),
    errorMessage: 'PIN code could not be looked up',
    readOnly: true,
    idempotent: true,
  }),
  op('dl_verify', 'Driving licence check', 'Checks a driving licence number (2 letters + 13 digits).', 'POST', '/dl-verify', {
    body: { dl_number: '{{inputs.dl_number}}', dob: '{{inputs.dob}}' },
    inputs: [str('dl_number', 'Licence number', true), str('dob', 'Date of birth')],
    outputMapping: { valid: '$.valid', name: '$.name', valid_until: '$.valid_until', reason: '$.reason' },
    successCondition: validOk('valid'),
    errorMessage: 'Licence could not be verified',
    readOnly: true,
    idempotent: true,
  }),
]);

/** The TransitionInput of a transition spec (POST /v1/workflow-versions/:id/transitions). */
export function transitionBody(t) {
  const { access: _access, ...body } = t;
  return body;
}
/** The TransitionAccessInput of a transition spec (PUT /v1/transitions/:id/access). */
export const accessBody = (t) => structuredClone(t.access);
