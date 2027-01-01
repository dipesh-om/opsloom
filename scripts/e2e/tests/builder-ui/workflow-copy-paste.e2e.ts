import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO, WorkflowGraphDTO, WorkspaceDTO } from '@wb/types';
import { clickHeaderAction, expectHeaderActionEnabled } from '../../support/header-actions';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const BUILDER = () => envUrl('BUILDER_URL');

async function axeAndShot(page: Page, label: string, width: number, axe = true) {
  if (axe) await checkAxe(page, label, width);
  await shot(page, label, width);
}

async function checkAxe(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } }).axe;
    const r = await axe.run({ include: [[document.querySelector('[role=dialog]') ? '[role=dialog]' : 'body']], exclude: [['[data-sonner-toaster]']] }, // the shell behind a modal is dimmed and not ours; toasts fade in
       { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
}

async function shot(page: Page, label: string, width: number) {
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

test.describe('[builder-ui] copy and paste of states and transitions (SP-T4) @core', () => {
  for (const width of [1440, 1024, 375]) test(`copy a state and a transition, paste them in the draft @${width}`, async ({ page, context }) => {
    test.setTimeout(180_000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BUILDER() });
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Copy ${uniqueKey('w').slice(-7)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_copy'), name: 'Copy me' });
    const v = wf.versions[0]!.id;
    const a = (await alice.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).states.find((s) => s.key === 'start')!; // a new workflow starts with its initial state
    await alice.post(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'Review', kind: 'normal', position: { x: 300, y: 160 } });
    await alice.post(`/v1/workflow-versions/${v}/transitions`, { key: 'again', name: 'Again', fromStateKey: 'start', toStateKey: 'start' });
    const go = await alice.post<{ id: string }>(`/v1/workflow-versions/${v}/transitions`, { key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'review' });
    const graph = () => alice.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);

    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}?sel=state:${a.id}`);
    await expectHeaderActionEnabled(page, 'Copy');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await clickHeaderAction(page, 'Copy');
    await expect(page.getByText('State copied')).toBeVisible();
    await clickHeaderAction(page, 'Paste');
    // the clashing keys get a suffix; the second initial state becomes a normal one; the self-loop comes along
    // The paste is one POST per row, states first: read states and transitions from the same graph, polled until both landed
    // (a state-only poll can pass between the state's POST and the transition's).
    await expect.poll(async () => {
      const g = await graph();
      return { states: g.states.map((s) => `${s.key}:${s.kind}`).sort(), transitions: g.transitions.map((t) => `${t.key} ${t.fromStateKey}>${t.toStateKey}`).sort() };
    }).toEqual({ states: ['done:final', 'review:normal', 'start:initial', 'start_2:normal'], transitions: ['again start>start', 'again_2 start_2>start_2', 'finish start>done', 'go start>review'] });
    await expect(page.getByText('Pasted 1 state and 1 transition')).toBeVisible();
    await axeAndShot(page, 'copy-paste-state', width, false);

    // a transition between states that are in the draft
    await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}?sel=transition:${go.id}`);
    await clickHeaderAction(page, 'Copy');
    await expect(page.getByText('Transition copied')).toBeVisible();
    await clickHeaderAction(page, 'Paste');
    await expect.poll(async () => (await graph()).transitions.some((t) => t.key === 'go_2' && t.fromStateKey === 'start' && t.toStateKey === 'review')).toBe(true);

    // a copy from another workspace is refused
    await page.evaluate(() => navigator.clipboard.writeText(JSON.stringify({ format: 'wb.workflow-fragment', formatVersion: 1, workspaceId: 'elsewhere', states: [], transitions: [] })));
    await clickHeaderAction(page, 'Paste');
    await expect(page.getByText('copied from another workspace')).toBeVisible();
    expect((await graph()).states).toHaveLength(4);
  });
});
