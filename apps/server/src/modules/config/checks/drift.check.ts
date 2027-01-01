import { objectHash, objectId, renderPackage, type Change } from '@wb/config-format';
import type { CheckFinding } from '@wb/types';
import { sql } from 'kysely';
import type { PlanCheck } from '../plan/checks';
import { finding } from './finding';

/**
 * The target changed outside the package: an object the plan changes, renames or removes whose files no longer hash to what the last apply recorded for it
 * (`config_applied_objects`, written by the apply from the same `objectHash` of the rendered state). Only the objects the plan touches are judged: the plan would
 * overwrite that edit. It is the one code a person may accept outside dev (`--accept drift`: the approved plan still names it). No value is read or reported:
 * the object id and a count only.
 *
 * Limit: the hash is of the object's FILE, and several objects share one (every column id of a table hashes the whole table file; settings and attributes are shared too).
 * So a column the plan touches is reported when only another column, or the table's own header, was edited by hand: it over-reports (never under-reports), and the message says
 * it is the file of the object that changed.
 */
export const driftCheck: PlanCheck = {
  name: 'drift',
  async run(i) {
    const touched = new Map<string, string>();
    for (const c of i.changes as Change[]) {
      if (c.op === 'add') continue;
      touched.set(c.op === 'rename' && c.fromKey !== undefined ? objectId(c.kind, c.fromKey) : c.id, c.id);
    }
    if (touched.size === 0) return [];
    const recorded = new Map(
      (await sql<{ object_id: string; hash: string }>`select object_id, hash from public.config_applied_objects where workspace_id = ${i.ctx.workspaceId}::uuid and object_id = any (${[...touched.keys()]}::text[])`.execute(i.tx)).rows.map((r) => [r.object_id, r.hash]),
    );
    if (recorded.size === 0) return [];
    const files = renderPackage(i.current);
    const out: CheckFinding[] = [];
    for (const [id, was] of [...recorded].sort(([a], [b]) => (a < b ? -1 : 1))) {
      let now: string;
      try {
        now = objectHash(files, id);
      } catch (err) {
        // only an object with no file of its own is skipped; anything else (an unknown object kind, a render fault) is a real error and fails the plan
        if (err instanceof Error && err.message.startsWith('no files hold ')) continue;
        throw err;
      }
      if (now !== was) out.push(finding('drift', 'blocks', touched.get(id) ?? id, 'drift', 'The file of this object changed in the target after the last apply (objects that share a file are reported together) and this plan would overwrite it; review it, then accept it with --accept drift', 1));
    }
    return out;
  },
};
