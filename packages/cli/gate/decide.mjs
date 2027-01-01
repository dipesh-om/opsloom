// The decision of the prod gate (see wb-prod-gate.mjs): pure, so it can be tested without GitHub. Fail closed: anything not proven is a refusal.
const TOKEN = /^[A-Za-z0-9_-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const APPROVAL = /^wb-plan-approved ([A-Za-z0-9_-]+) ([0-9a-f]{40})$/;

const refuse = (reason, message) => ({ ok: false, reason, message });
const time = (v) => (typeof v === 'string' ? Date.parse(v) : Number.NaN);

/**
 * @param {{ plan: { id?: unknown }, meta: { id?: unknown, commit?: unknown }, sha: string, plannedAt?: string, mainHead?: string,
 *   pr: { merged_at?: string | null, merge_commit_sha?: string } | null,
 *   comments: { body?: string, user?: { login?: string, type?: string }, created_at?: string, updated_at?: string }[],
 *   permissionOf: (login: string) => Promise<string> }} input
 * @returns {Promise<{ ok: true, id: string } | { ok: false, reason: string, message: string }>}
 */
export async function decide({ plan, meta, sha, plannedAt: plannedAtText, mainHead, pr, comments, permissionOf }) {
  const id = typeof plan?.id === 'string' ? plan.id : '';
  if (!TOKEN.test(id) || typeof meta?.id !== 'string' || !TOKEN.test(meta.id)) return refuse('no-plan-id', 'There is no usable plan id: the prod plan did not record one. Nothing is applied.');
  if (meta.id !== id) return refuse('plan-id-mismatch', `The plan file says ${id} but the recorded plan says ${meta.id}. Nothing is applied.`);
  if (typeof sha !== 'string' || !SHA.test(sha) || typeof meta.commit !== 'string' || !SHA.test(meta.commit) || meta.commit !== sha) return refuse('plan-other-commit', `The plan was made for commit ${String(meta.commit)}, not for ${String(sha)}. Nothing is applied.`);
  const plannedAt = time(plannedAtText);
  if (Number.isNaN(plannedAt)) return refuse('no-plan-time', 'GitHub did not report when the plan-prod job finished, so approvals cannot be ordered against the plan. Nothing is applied.');
  if (mainHead !== sha) return refuse('main-moved', `Commit ${sha} is not the head of main (${String(mainHead)}): a newer merge exists, so this plan is stale. Approve and apply the newest run instead. Nothing is applied.`);
  if (!pr || !pr.merged_at || pr.merge_commit_sha !== sha) return refuse('no-merged-pr', `Commit ${sha} is not the merge of a pull request, so there is no change request to hold an approval. Nothing is applied.`);

  const how = `A repository admin approves by commenting exactly "wb-plan-approved ${id} ${sha}" on the merged pull request after the plan was made, then re-runs this job.`;
  let last = refuse('no-approval', `Plan ${id} for ${sha} has not been approved. ${how}`);
  for (const c of comments ?? []) {
    const m = APPROVAL.exec(String(c.body ?? '').trim());
    if (!m) continue;
    if (m[1] !== id) { last = refuse('approval-id-mismatch', `An approval names plan ${m[1]}, not ${id}. ${how}`); continue; }
    if (m[2] !== sha) { last = refuse('approval-other-commit', `An approval names commit ${m[2]}, not ${sha}. ${how}`); continue; }
    const login = c.user?.login;
    if (c.user?.type !== 'User' || !login) { last = refuse('approval-not-admin', `The approval was not given by a person with admin permission on this repository (a bot or unknown author). ${how}`); continue; }
    const created = time(c.created_at);
    const updated = time(c.updated_at);
    if (Number.isNaN(created) || Number.isNaN(updated) || updated !== created) { last = refuse('approval-edited', `The approval by ${login} was edited after it was written, or its time is missing; write a new comment. ${how}`); continue; }
    if (created < plannedAt) { last = refuse('approval-before-plan', `The approval by ${login} was given before this plan was made, so it cannot have read it. ${how}`); continue; }
    let permission = '';
    try { permission = await permissionOf(login); } catch { permission = ''; }
    if (permission !== 'admin') { last = refuse('approval-not-admin', `${login} does not have admin permission on this repository (or it could not be checked). ${how}`); continue; }
    return { ok: true, id };
  }
  return last;
}
