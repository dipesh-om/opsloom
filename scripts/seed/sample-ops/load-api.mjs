// Loads generated Sample Ops rows through /v1 (cleanup-2 plan, Task 8). Rows are created in the order the generator yields them (link
// order), each with its stable id (`rowId`), so a second run finds every row by id first and sends no write. Runs are real: the run is
// started and every history transition is fired through the engine as the role that owns the step (the `at` times of a history cannot
// be replayed: the engine stamps its own clock).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireTransition, idemKey, uploadSignedFile } from '../lib/api.mjs';
import { rowId } from './ids.mjs';

/** Who fires which transition (the package's `allowedRoles`). */
const ACTOR_ROLE = { assign: 'dispatcher', start: 'technician', complete: 'technician', invoice: 'finance', submit: 'technician', approve: 'supervisor' };
/** The state each transition leads to: how a half-finished run resumes. */
const LEADS_TO = { assign: 'assigned', start: 'in_progress', complete: 'done', invoice: 'invoiced', submit: 'submitted', approve: 'approved' };

const PHOTO = join(import.meta.dirname, '../files/handover.jpg');

/**
 * The checklist of an inspection submit with real photos: a checklist value is checked against the file store (each photo is an upload issued for this
 * column and row), so every photo of the generated value is uploaded first and its path, size and type replace the made-up ones.
 */
export async function withUploadedPhotos(user, { tableId, columnId, rowId }, checklist, upload = uploadSignedFile) {
  const buf = readFileSync(PHOTO);
  const mime = 'image/jpeg';
  const shots = {};
  for (const [id, shot] of Object.entries(checklist.shots ?? {})) {
    const photos = [];
    for (const p of shot.photos ?? []) {
      const signed = await user.post(`/v1/tables/${tableId}/files/upload-url`, { columnId, rowId, name: p.name, size: buf.length, mime });
      await upload(signed, buf, mime, p.name);
      photos.push({ path: signed.path, name: p.name, size: buf.length, mime });
    }
    shots[id] = { ...shot, photos };
  }
  return { ...checklist, shots };
}

const items = (v) => (Array.isArray(v) ? v : (v?.items ?? v?.rows ?? []));
const stateKey = (s) => (typeof s?.state === 'string' ? s.state : (s?.state?.key ?? s?.run?.state?.key ?? s?.run?.state ?? null));

/**
 * @param {{get: Function, post: Function}} api owner client
 * @param {AsyncIterable<{table: string, key: string, id: string, values: Record<string, unknown>, run?: any}>} lines
 * @param {{ws: string, liveRuns?: boolean, apiFor?: (role: string) => Promise<any>, log?: (s: string) => void}} o
 * @returns {Promise<{rows: number, runs: number}>} rows and runs written by this call
 */
export async function loadRowsViaApi(api, lines, { ws, liveRuns = true, apiFor, technicianMember, upload, log = () => {} }) {
  const tableId = new Map();
  for (const m of items(await api.get(`/v1/workspaces/${ws}/modules`))) for (const t of m.tables ?? []) tableId.set(t.key, t.id);
  const workflowId = new Map();
  if (liveRuns) for (const w of items(await api.get(`/v1/workspaces/${ws}/workflows`))) if (!w.archivedAt && w.publishedVersionId) workflowId.set(w.key, w.id);
  const actors = new Map();
  const as = async (role) => {
    if (!actors.has(role)) actors.set(role, await apiFor(role));
    return actors.get(role);
  };

  let rows = 0;
  let lastLogged = 0;
  let runs = 0;
  for await (const line of lines) {
    const tid = tableId.get(line.table);
    if (!tid) throw new Error(`sample-ops load: table ${line.table} does not exist (apply the package first)`);
    const id = rowId(line.table, line.key);
    let got = await api.get(`/v1/tables/${tid}/rows/${id}`).catch((e) => {
      if (e?.status === 404) return null;
      throw e;
    });
    if (!got) {
      // the status column is written by the engine, never by a row write
      const values = Object.fromEntries(
        Object.entries(line.values)
          .filter(([k]) => !(line.run && k === 'status'))
          .map(([k, v]) => [k, v && typeof v === 'object' && 'ref' in v ? rowId(...v.ref.split('/')) : v]),
      );
      // the technician row scope is `row.technician.member == actor`: the one technician person stands for every generated technician
      if (line.table === 'technicians' && technicianMember) values.member = technicianMember;
      await api.post(`/v1/tables/${tid}/rows`, { id, values });
      rows++;
      got = await api.get(`/v1/tables/${tid}/rows/${id}`);
    }
    if (!liveRuns || !line.run) continue;

    const wf = workflowId.get(line.run.workflow);
    if (!wf) throw new Error(`sample-ops load: workflow ${line.run.workflow} is not published`);
    let status = (got.statuses ?? []).find((s) => s.workflowId === wf);
    if (!status) throw new Error(`sample-ops load: ${line.table}/${line.key} has no ${line.run.workflow} status column`);
    if (!status.run) {
      await api.post(`/v1/tables/${tid}/rows/${id}/runs/${status.statusColumnId}`, { input: {} }, { idempotencyKey: idemKey('sample-ops', line.table, line.key, 'start') });
      status = ((await api.get(`/v1/tables/${tid}/rows/${id}`)).statuses ?? []).find((s) => s.workflowId === wf);
      runs++;
    }
    const now = stateKey(status);
    let todo = line.run.history;
    const done = todo.findIndex((h) => LEADS_TO[h.transition] === now);
    if (done >= 0) todo = todo.slice(done + 1);
    for (const h of todo) {
      const user = await as(ACTOR_ROLE[h.transition]);
      let input = h.input ?? {};
      if (input.checklist) {
        const columnId = (await api.get(`/v1/tables/${tid}`)).columns.find((c) => c.key === 'checklist')?.id;
        if (!columnId) throw new Error(`sample-ops load: ${line.table} has no checklist column`);
        input = { ...input, checklist: await withUploadedPhotos(user, { tableId: tid, columnId, rowId: id }, input.checklist, upload) };
      }
      try {
        await fireTransition(user, status.run.id, h.transition, { input, idempotencyKey: idemKey('sample-ops', line.table, line.key, h.transition, status.run.id) });
      } catch (e) {
        throw new Error(`sample-ops load: ${line.table}/${line.key} ${h.transition} as ${ACTOR_ROLE[h.transition]} failed: ${e.message}`);
      }
    }
    if (rows > 0 && rows % 50 === 0 && rows !== lastLogged) { lastLogged = rows; log(`  ${rows} rows, ${runs} runs`); }
  }
  return { rows, runs };
}
