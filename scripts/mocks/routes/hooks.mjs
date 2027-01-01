// Webhook capture (Track D Task 9; 02 §11.4). A receiver for the engine's `webhook` emitter target:
//   POST   /hooks/capture/:name[?fail=N]  stores {headers, body}; answers 200 {ok: true, n} (n = calls so far). With
//                                         `fail=N` the first N calls of `name` answer 503 and are still captured (Task 13b).
//   GET    /hooks/captured/:name          → [{headers, body}], oldest first
//   DELETE /hooks/captured/:name          → 204, clears the captures and the fail counter of `name`

/** name → [{headers, body}]; the newest MAX_CAPTURED per name are kept (a long-running mock must not grow without bound). */
const captured = new Map();
const MAX_CAPTURED = 1000;
/** name → calls so far (the `n` and `fail=N` counter; not bounded by the cap above). */
const counts = new Map();

export default [
  {
    method: 'POST',
    path: '/hooks/capture/:name',
    handle(req) {
      const list = captured.get(req.params.name) ?? [];
      list.push({ headers: req.headers, body: req.body });
      if (list.length > MAX_CAPTURED) list.shift();
      captured.set(req.params.name, list);
      const n = (counts.get(req.params.name) ?? 0) + 1;
      counts.set(req.params.name, n);
      const fail = Number.parseInt(req.query.get('fail') ?? '0', 10);
      if (Number.isFinite(fail) && n <= fail) return { status: 503, json: { error: 'mock hook failing', n } };
      return { json: { ok: true, n } };
    },
  },
  {
    method: 'GET',
    path: '/hooks/captured/:name',
    handle(req) {
      return { json: captured.get(req.params.name) ?? [] };
    },
  },
  {
    method: 'DELETE',
    path: '/hooks/captured/:name',
    handle(req) {
      captured.delete(req.params.name);
      counts.delete(req.params.name);
      return { status: 204 };
    },
  },
];
