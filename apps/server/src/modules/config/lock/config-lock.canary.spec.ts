import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Task 27: a locked workspace refuses every configuration write that does not come through apply. The refusal is the `@ConfigWrite()` decorator (read by the
// global `ConfigLockInterceptor`); this test fails until every state-changing route of a configuration controller carries it, so a new route cannot be forgotten.
//
// CONFIG_CONTROLLERS: every controller whose non-GET routes may change configuration. Each of its routes must carry `@ConfigWrite()` or be named in OPERATIONAL
// (`file:handler`) with the reason it is operational data or a read.
// PENDING: controllers the task lists that are not tagged yet (the next slices of Task 27 empty it; an entry here is a known gap, not an exemption).
const CONFIG_CONTROLLERS = [
  'modules/tables/tables.controller.ts',
  'modules/tables/columns.controller.ts',
  'modules/tables/modules.controller.ts',
  'modules/tables/table-keys.controller.ts',
  'modules/tables/views/views.controller.ts',
  'modules/access/grants.controller.ts',
  'modules/access/workflow-access.controller.ts',
  'modules/engine/workflows.controller.ts',
  'modules/engine/bindings.controller.ts',
  'modules/engine/automation/invokers.controller.ts',
  'modules/engine/samples/samples.controller.ts',
  'modules/engine/pipeline/sample-capture.controller.ts',
  'modules/engine/automation/event-types.controller.ts',
  'modules/engine/templates/templates.controller.ts',
  'modules/forms/forms.controller.ts',
  'modules/functions/functions.controller.ts',
  'modules/rules/rules.controller.ts',
  'modules/reports/reports.controller.ts',
  'modules/workspace/roles.controller.ts',
  'modules/workspace/attributes.controller.ts',
  'modules/workspace/workspaces.controller.ts',
  'modules/integrations/connectors.controller.ts',
  'modules/integrations/vendors/vendor-install.controller.ts',
  'modules/integrations/templates/templates.controller.ts',
  'modules/inflow/connections/connections.controller.ts',
  'modules/inflow/syncs/syncs.controller.ts',
  'modules/integrations/delivery/email-settings.controller.ts',
  'modules/integrations/delivery/preferences.controller.ts',
  'modules/integrations/payments/install.controller.ts',
  'modules/integrations/payments/cashfree/cashfree.terminals.controller.ts',
  'modules/integrations/payments/payments.controller.ts',
];

// NOT_CONFIG: every other controller with a non-GET route, with the reason its routes are not configuration. A new controller must be put in one list or the other.
const NOT_CONFIG: Record<string, string> = {
  'common/storage/local-storage.controller.ts': 'dev-only local object storage endpoint (uploads of file bytes)',
  'modules/access/explain.controller.ts': 'explains an access decision: a read over POST',
  'modules/api-keys/api-keys.controller.ts': 'keys are credentials, managed by their own scope rules (config:apply keys act through apply)',
  'modules/collab/assignees.controller.ts': 'operational: who works a row',
  'modules/collab/attachments.controller.ts': 'operational: files on a row',
  'modules/collab/comments.controller.ts': 'operational: comments on a row',
  'modules/collab/followers.controller.ts': 'operational: who follows a row',
  'modules/collab/notifications.controller.ts': 'operational: a person\'s own notifications',
  'modules/config/config.controller.ts': 'the config-as-code surface itself: plan, approve, deploy and lock have their own guards (apply is the allowed writer; the policy route stays open to admins by decision)',
  'modules/rows/query/query.controller.ts': 'read-only POST twins of the row list, facet, group-count and export GETs: the body carries rowIds (too long for a URL); no writes',
  'modules/engine/automation/webhook.controller.ts': 'inbound webhook: operational events, authenticated by its own secret',
  'modules/engine/ledger.controller.ts': 'operational: ledger entries',
  'modules/engine/pipeline/runs.controller.ts': 'operational: starting, resuming and cancelling runs',
  'modules/engine/pipeline/sample-run.controller.ts': 'operational: runs a workflow on a sample, nothing is changed',
  'modules/functions/bindings.controller.ts': 'resolve and run evaluate a function: compute, nothing is changed',
  'modules/identity/security.controller.ts': 'a person\'s own sign-in security (MFA, sessions), not workspace configuration',
  'modules/inflow/csv/csv.controller.ts': 'operational: loads data through a sync into tables; config-data tables refuse it in the row writer',
  'modules/inflow/preview/preview.controller.ts': 'previews a sync and infers a schema: nothing is changed',
  'modules/inflow/runs/runs.controller.ts': 'operational: cancel or approve a run',
  'modules/inflow/webhook/webhook.controller.ts': 'inbound webhook: operational data, authenticated by its own secret',
  'modules/integrations/delivery/channels.controller.ts': 'sends a test email: nothing is changed',
  'modules/integrations/execute.controller.ts': 'executes a connector call: operational',
  'modules/integrations/payments/webhook.controller.ts': 'inbound payment webhook: operational, signed by the provider',
  'modules/ledger/ledger.controller.ts': 'operational: ledger entries',
  'modules/migration/migration.controller.ts': 'one-time data migration into operational tables under a window and token; config-data tables refuse it in the row writer',
  'modules/migration/overdue.controller.ts': 'operational: restarts the timers of one migrated run; no configuration is written',
  'modules/platform/access-grants.controller.ts': 'platform break-glass grants: their own rules',
  'modules/platform/db-roles.controller.ts': 'platform administration, not a workspace route',
  'modules/platform/jobs.controller.ts': 'platform administration, not a workspace route',
  'modules/platform/members.controller.ts': 'platform administration, not a workspace route',
  'modules/platform/workspace-platform-access.controller.ts': 'platform administration, not a workspace route',
  'modules/platform/workspaces.controller.ts': 'platform administration, not a workspace route',
  'modules/rows/rows.controller.ts': 'operational row writes; the rows of config-data tables are refused in the row writer (not here)',
  'modules/rows/unmask.controller.ts': 'operational: a logged reveal of a masked value',
  'modules/rows/sensitive-backfill.controller.ts': 'operational: seals row values into the vault (data, not configuration); audited, admin only',
  'modules/rules/rules-reports.controller.ts': 'rule comparison reports: operational analysis; explain changes nothing',
  'modules/tables/views/user-state.controller.ts': 'a person\'s own view state (sort, filters they last used)',
  'modules/transitions/transitions.controller.ts': 'operational: moves a row through its states',
  'modules/workspace/audit.controller.ts': 'audit export requests: reads',
  'modules/workspace/branding-host.controller.ts': 'host branding lookup',
  'modules/workspace/invitations.controller.ts': 'people: who is in the workspace, not its configuration',
  'modules/workspace/members.controller.ts': 'people: membership and role assignment, not role definitions (those are tagged)',
  'modules/workspace/profile.controller.ts': 'a person\'s own profile',
};
const PENDING: string[] = [];

const OPERATIONAL: Record<string, string> = {
  'modules/integrations/delivery/email-settings.controller.ts:test': 'sends a test email: nothing is changed',
  'modules/integrations/delivery/preferences.controller.ts:putMine': 'a person\'s own notification preferences, not workspace configuration',
  'modules/integrations/payments/install.controller.ts:setSecret': 'a credential, never in the package; secrets are rotated outside config as code',
  'modules/integrations/payments/install.controller.ts:rotateWebhookSecret': 'a credential, never in the package; rotated outside config as code',
  'modules/integrations/payments/cashfree/cashfree.terminals.controller.ts:sync': 'refreshes a terminal from the provider: operational',
  'modules/integrations/templates/templates.controller.ts:render': 'renders a template with sample data: nothing is changed',
  'modules/inflow/connections/connections.controller.ts:test': 'tests a connection and returns the result: nothing is changed',
  'modules/inflow/syncs/syncs.controller.ts:run': 'starts a run of a sync: operational data (a run), not configuration',
  'modules/engine/workflows.controller.ts:validate': 'checks a version and returns the report: nothing is changed',
  'modules/forms/forms.controller.ts:check': 'checks a form version and returns the report: nothing is changed',
  'modules/functions/functions.controller.ts:test': 'runs the draft function against its tests: nothing is changed',
  'modules/rules/rules.controller.ts:tryDraft': 'evaluates a draft rule on sample input: nothing is changed',
  'modules/rules/rules.controller.ts:runDraftTests': 'runs the draft rule tests: nothing is changed',
  'modules/rules/rules.controller.ts:impact': 'replays a draft rule over history for a report: configuration is not changed',
  'modules/reports/reports.controller.ts:build': 'builds the derived result of an existing report definition (operational data, like a refresh)',
  'modules/reports/reports.controller.ts:refresh': 'refreshes the derived result of a report (operational data)',
  'modules/workspace/workspaces.controller.ts:create': 'creates a new workspace: there is no workspace to be locked yet',
  'modules/workspace/workspaces.controller.ts:transfer': 'ownership transfer is an owner decision with its own rules, not configuration',
  'modules/workspace/workspaces.controller.ts:ownerDelete': 'workspace deletion is the owner lifecycle, not configuration',
};

const src = join(__dirname, '..', '..', '..');
const HTTP = /^\s*@(Post|Put|Patch|Delete)\(/;

/** The routes of a controller file: for each non-GET route decorator, the handler name and whether the decorator block carries `@ConfigWrite(`. */
export function routesOf(text: string): { handler: string; tagged: boolean }[] {
  const lines = text.split('\n');
  const out: { handler: string; tagged: boolean }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!HTTP.test(lines[i]!)) continue;
    // the decorator block: from the first decorator line above (contiguous `@`/comment lines) to the method signature below
    let a = i;
    while (a > 0 && /^\s*(@|\/?\*|\*|\/\/)/.test(lines[a - 1]!)) a--;
    let b = i;
    while (b < lines.length && !/^\s*(?:async\s+)?(?:public\s+)?([A-Za-z_$][\w$]*)\s*[<(]/.test(lines[b]!.replace(/^\s*@.*\)\s*$/, ''))) b++;
    const sig = /^\s*(?:async\s+)?(?:public\s+)?([A-Za-z_$][\w$]*)\s*[<(]/.exec(lines[b] ?? '');
    const block = lines.slice(a, b + 1).join('\n');
    out.push({ handler: sig?.[1] ?? `line${i + 1}`, tagged: /@ConfigWrite\(/.test(block) });
  }
  return out;
}

describe('[security] [platform] config-write canary', () => {
  test('every state-changing route of a configuration controller is @ConfigWrite or listed as operational', () => {
    const untagged: string[] = [];
    for (const f of CONFIG_CONTROLLERS) {
      if (PENDING.includes(f)) continue;
      const routes = routesOf(readFileSync(join(src, f), 'utf8'));
      expect(routes.length).toBeGreaterThan(0);
      for (const r of routes) if (!r.tagged && !(`${f}:${r.handler}` in OPERATIONAL)) untagged.push(`${f}:${r.handler}`);
    }
    expect(untagged).toEqual([]);
  });

  test('the controller list names files that exist and the exemptions name routes that exist', () => {
    for (const f of [...CONFIG_CONTROLLERS, ...PENDING]) expect(statSync(join(src, f)).isFile()).toBe(true);
    for (const key of Object.keys(OPERATIONAL)) {
      const [f, h] = key.split(':') as [string, string];
      expect(routesOf(readFileSync(join(src, f), 'utf8')).map((r) => r.handler)).toContain(h);
    }
  });

  test('the scanner sees a tagged and an untagged route', () => {
    const text = ["  @Post('a')", '  @ConfigWrite()', '  one(): void {}', '', "  @Put('b')", '  two(', '    x: string,', '  ): void {}'].join('\n');
    expect(routesOf(text)).toEqual([{ handler: 'one', tagged: true }, { handler: 'two', tagged: false }]);
  });

  const withWrites = (): string[] => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : f.endsWith('.controller.ts') ? [join(d, f)] : []));
    return walk(src).map((f) => f.slice(src.length + 1).split('\\').join('/')).filter((f) => readFileSync(join(src, f), 'utf8').split('\n').some((l) => HTTP.test(l)));
  };

  test('every controller with a non-GET route is a config controller or listed as not configuration, with a reason', () => {
    const known = new Set([...CONFIG_CONTROLLERS, ...PENDING, ...Object.keys(NOT_CONFIG)]);
    expect(withWrites().filter((f) => !known.has(f))).toEqual([]);
  });

  test('a controller is not in both lists, and a not-configuration controller carries no tag', () => {
    for (const f of Object.keys(NOT_CONFIG)) {
      expect(CONFIG_CONTROLLERS).not.toContain(f);
      expect({ f, tagged: /@ConfigWrite\(/.test(readFileSync(join(src, f), 'utf8')) }).toEqual({ f, tagged: false });
    }
    for (const f of Object.keys(NOT_CONFIG)) expect(statSync(join(src, f)).isFile()).toBe(true);
  });
});
