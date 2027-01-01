// The prod gate. Shipped inside the pinned @wb/cli package and run by the deploy-prod job from the installed package, never from the
// repository, so a change to the repository cannot weaken it. deploy-prod applies a plan ONLY if a repository admin approved exactly
// that plan on the pull request that was merged; this script exits 1 and writes nothing in every other case, and on any error.
// It does not use GitHub environment required reviewers (a paid feature on private repositories).
//
// To approve: after the plan-prod job ran, a repository admin comments on the merged pull request, as the whole comment:
//     wb-plan-approved <plan-id> <40-character commit sha>
// (the id and the commit are in the plan-prod job summary), then re-runs the failed deploy-prod job.
//
// Refused: no plan id, the plan file and its record disagree, a plan made for another commit, a commit that is not the merge of a pull
// request or not the head of main, no approval, an approval for another plan or commit, a commenter without admin permission (or a bot),
// an approval given before the plan job finished (GitHub's clock), an edited approval, and any failure to ask GitHub (fail closed).
import { appendFileSync, readFileSync } from 'node:fs';
import { decide } from './decide.mjs';

async function main() {
  const { GITHUB_API_URL = 'https://api.github.com', GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_RUN_ID, GH_TOKEN, GITHUB_OUTPUT } = process.env;
  if (!GITHUB_REPOSITORY || !GITHUB_SHA || !GITHUB_RUN_ID || !GH_TOKEN) throw new Error('GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_RUN_ID and GH_TOKEN are required');
  const get = async (path) => {
    const r = await fetch(`${GITHUB_API_URL}${path}`, { headers: { authorization: `Bearer ${GH_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
    if (!r.ok) throw new Error(`GitHub answered ${r.status} for ${path.split('?')[0]}`);
    return r.json();
  };
  const repo = `/repos/${GITHUB_REPOSITORY}`;
  const plan = JSON.parse(readFileSync('prod-plan.json', 'utf8'));
  const meta = JSON.parse(readFileSync('prod-plan-meta.json', 'utf8'));
  const prs = await get(`${repo}/commits/${GITHUB_SHA}/pulls`);
  const pr = (Array.isArray(prs) ? prs : []).find((p) => p.merged_at && p.merge_commit_sha === GITHUB_SHA) ?? null;
  const comments = [];
  if (pr) {
    for (let page = 1; page <= 10; page++) {
      const batch = await get(`${repo}/issues/${pr.number}/comments?per_page=100&page=${page}`);
      comments.push(...batch);
      if (batch.length < 100) break;
    }
  }
  const jobs = await get(`${repo}/actions/runs/${GITHUB_RUN_ID}/jobs?per_page=100`);
  const plannedAt = (jobs?.jobs ?? []).find((j) => j.name === 'plan-prod')?.completed_at;
  const mainHead = (await get(`${repo}/branches/main`))?.commit?.sha;
  const permissionOf = async (login) => (await get(`${repo}/collaborators/${encodeURIComponent(login)}/permission`)).permission;
  const d = await decide({ plan, meta, sha: GITHUB_SHA, plannedAt, mainHead, pr, comments, permissionOf });
  if (!d.ok) {
    console.error(`wb prod gate: refused (${d.reason}): ${d.message}`);
    process.exit(1);
  }
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `plan_id=${d.id}\n`);
  console.log(`wb prod gate: plan ${d.id} for ${GITHUB_SHA} was approved by a repository admin`);
}

main().catch((e) => {
  console.error(`wb prod gate: refused (error): ${e instanceof Error ? e.message : String(e)}. Nothing is applied.`);
  process.exit(1);
});
