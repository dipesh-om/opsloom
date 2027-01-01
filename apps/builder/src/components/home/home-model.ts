// What the builder home shows, decided here and only drawn by the components (pure: imported by `node --test`).
import type { NavKey } from "@/lib/nav";

export type Tile = { key: "modules" | "workflows" | "forms" | "rules"; count: string; sub?: string };

const DAY_MS = 24 * 60 * 60 * 1000;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Tiles for the sections the person may open, in this order. A section with `undefined` data is skipped. */
export function homeTiles(
  allowed: ReadonlySet<NavKey>,
  data: { modules?: { tables: number }[]; workflows?: { draftVersionId: string | null }[]; forms?: unknown[]; rules?: unknown[] },
): Tile[] {
  const tiles: Tile[] = [];
  if (allowed.has("modules") && data.modules) tiles.push({ key: "modules", count: String(data.modules.length), sub: plural(data.modules.reduce((n, m) => n + m.tables, 0), "table") });
  if (allowed.has("workflows") && data.workflows) {
    const drafts = unpublishedDrafts(data.workflows.map((w) => ({ name: "", ...w }))).length;
    tiles.push({ key: "workflows", count: String(data.workflows.length), ...(drafts > 0 ? { sub: plural(drafts, "draft") } : {}) });
  }
  if (allowed.has("forms") && data.forms) tiles.push({ key: "forms", count: String(data.forms.length) });
  if (allowed.has("rules") && data.rules) tiles.push({ key: "rules", count: String(data.rules.length) });
  return tiles;
}

/** Workflows that have a draft, by name. */
export function unpublishedDrafts<T extends { name: string; draftVersionId: string | null }>(workflows: readonly T[]): T[] {
  return workflows.filter((w) => w.draftVersionId !== null).sort((a, b) => a.name.localeCompare(b.name));
}

/** How many of one page of failed runs were last updated in the last 24 hours (a failure's update is when it failed), and whether the page was full. */
export function failedLastDay(runs: readonly { updatedAt: string }[], hasMore: boolean, now: Date): { count: number; capped: boolean } {
  const since = now.getTime() - DAY_MS;
  return { count: runs.filter((r) => Date.parse(r.updatedAt) >= since).length, capped: hasMore };
}

export type FirstSteps = { module: boolean; workflow: boolean; form: boolean; run: boolean };

export function firstSteps(data: { modules: { tables: number }[]; workflows: unknown[]; forms: unknown[]; runs: unknown[] }): FirstSteps {
  return { module: data.modules.some((m) => m.tables > 0), workflow: data.workflows.length > 0, form: data.forms.length > 0, run: data.runs.length > 0 };
}

/** Shown until all four are done; once done (or once the stored flag says so) never again. */
export function showsFirstSteps(steps: FirstSteps, completedBefore: boolean): boolean {
  return !completedBefore && !(steps.module && steps.workflow && steps.form && steps.run);
}

/** "7", or "50+" when the page was full. */
export function cappedCount(shown: number, capped: boolean): string {
  return capped ? `${shown}+` : String(shown);
}

/** An audit code in words: "workflow.version_publish" -> "Workflow version publish". */
export function readableCode(code: string): string {
  const words = code.replace(/[._:-]+/g, " ").replace(/\s+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : code;
}

// Verbs an audit action can end in, base form -> past tense (a regular verb is listed by its base only; the past forms are derived).
const BASES = "accept add apply approve archive backfill build bypass call cancel clear close create delete deny ensure expire export fail fire grant import install join lift lock open override post publish purge refresh reject remove rename reorder request resend reset restart revoke rotate save schedule seed send set settle sync unlock unmask update use verify watch release change grant".split(" ");
const IRREGULAR: Record<string, string> = { apply: "applied", deny: "denied", fail: "failed", override: "overrode", send: "sent", set: "set", reset: "reset", resend: "resent", sync: "synced", upsert: "saved", build: "built", run: "ran", read: "read", roll: "rolled back" };
const verbs = new Map<string, string>(); // any form of a verb -> its past tense
for (const b of [...BASES, ...Object.keys(IRREGULAR)]) {
  const past = IRREGULAR[b] ?? (b.endsWith("e") ? `${b}d` : `${b}ed`);
  verbs.set(b, past);
  verbs.set(past, past);
}
for (const [form, past] of [["sent", "sent"], ["overridden", "overrode"], ["saved", "saved"], ["rolled", "rolled back"], ["broken", "marked broken"], ["lifted", "lifted"], ["released", "released"], ["changed", "changed"], ["linked", "linked"], ["verified", "verified"], ["unverified", "unverified"]] as const) verbs.set(form, past);
const DROP = new Set(["as", "back"]); // left out of the qualifier: "rolled back" already says it
const stem = (w: string) => w.replace(/s$/, "");
const words = (code: string): string[] => code.split(/[._:\-\s]+/).filter(Boolean).map((w) => w.toLowerCase());

/** Codes the rule above would only half-say ("Changed workspace (platform db roles checked)"): said by hand. Keyed `action targetType`. */
const SAID: Record<string, string> = {
  "access.transition transition": "Changed a transition's access rules",
  "birthday.waiver ledger_entry": "Posted a birthday waiver to the ledger",
  "member.attributes_bulk workspace": "Changed member attributes in bulk",
  "migration.batch.history migration_batch": "Changed migration batch history",
  "migration.batch.ledger migration_batch": "Changed migration batch ledger",
  "migration.batch.rows migration_batch": "Changed migration batch rows",
  "migration.batch.runs migration_batch": "Changed migration batch runs",
  "payment_connector.webhook_secret_rotated connector": "Rotated payment connector webhook secret",
  "platform.workspace.quotas workspace": "Changed workspace quotas",
  "report.access report": "Changed which roles can use a report",
  "workflow.hub_scope_changed workflow_version": "Changed workflow hub scope",
  "workspace.k_min_floor.changed workspace": "Changed the workspace's minimum group size for reports",
  "workspace.mfa_policy_changed workspace": "Changed workspace MFA policy",
  "column.calc_failed column": "Failed to calculate column",
  "column.calc_hidden_override column": "Overrode a calculated column's hidden state",
  "column.calc_recompute_failed column": "Failed to recalculate column",
  "column.change_type column": "Changed column type",
  "column.change_type_failed column": "Failed to change column type",
  "column.unique_failed column": "Failed to make column unique",
  "compare.signed_off rule": "Signed off rule comparison",
  "config.lock workspace": "Locked workspace config",
  "denied.member.update member": "Denied member update",
  "denied.platform.apikey_auth api_key": "Denied platform API key sign-in",
  "file.attach table": "Attached file to table",
  "inflow_secret.cleared inflow_connection": "Cleared inflow connection secret",
  "inflow_sync.csv_import inflow_sync": "Imported inflow rows from CSV",
  "ledger.cutover ledger_settings": "Set ledger cutover",
  "ledger.drift.review ledger_line": "Reviewed ledger line drift",
  "ledger.opening.recompute ledger_account": "Recomputed ledger opening balance",
  "member.attributes_cleared member": "Cleared member attributes",
  "member.migrate member": "Migrated member",
  "member.status member": "Changed member status",
  "migration.batch.members migration_batch": "Changed migration batch members",
  "payment.refund payment_request": "Refunded payment request",
  "platform.break_glass.granted access_grant": "Granted break-glass access",
  "platform.break_glass.hidden_requested access_grant": "Requested break-glass access to hidden data",
  "platform.break_glass.read access_grant": "Viewed data with break-glass access",
  "platform.break_glass.used access_grant": "Used break-glass access",
  "platform.db_roles.checked workspace": "Checked workspace database roles",
  "platform.dlq.discard dead_letter": "Discarded a failed message",
  "platform.dlq.replay dead_letter": "Retried a failed message",
  "platform.jobs.retry workspace": "Retried workspace jobs",
  "platform.jobs.retry_attempted jobs": "Retried jobs",
  "platform.users.lookup user": "Looked up user",
  "report.k_min_rebuild_page_dead workspace": "Found pages that failed in the workspace rebuild",
  "rows.calc_backfill_skipped table": "Skipped calculated-column backfill on table",
  "rows.calc_recompute_skipped table": "Skipped calculated-column recompute on table",
  "rule.retired rule": "Retired rule",
  "run.fallback_fire run": "Started the fallback run",
  "run.hand_fire run": "Started a run by hand",
  "transition.bulk table": "Applied bulk transition to table",
  "workflow.run_variable_renamed workflow_version": "Renamed workflow run variable",
  "workflow.status_sync_failed workflow_version": "Failed to sync workflow status",
  "workflow.unpublish_fallback_skipped workflow_version": "Skipped unpublish fallback on workflow",
  "workflow.unpublished workflow_version": "Unpublished workflow",
  "workspace.transfer workspace": "Transferred workspace",
};

/**
 * An audit action and the type of thing it was done to as one plain sentence start, verb first and in the past tense, without saying anything twice:
 * "rule.create" on a rule is "Created rule", "payment_connector.deleted" on a connector "Deleted connector (payment)", "workflow.rolled_back" on a workflow version
 * "Rolled back workflow version". The words that are neither the verb nor in the target go in brackets after it; an action with no verb is "Changed ...". The thing's
 * own name, when there is one, is kept apart for the row to show after it.
 */
export function recentPhrase(action: string, targetType: string): string {
  const said = SAID[`${action} ${targetType}`];
  if (said) return said;
  const target = words(targetType);
  const inTarget = (w: string) => target.some((t) => stem(t) === stem(w));
  const all = words(action);
  const rest = all.filter((w) => !inTarget(w));
  const found = [...rest].reverse().find((w) => verbs.has(w)) ?? [...all].reverse().find((w) => verbs.has(w));
  const past = found ? verbs.get(found)! : "changed";
  const pastWords = past.split(" ");
  const qualifier = rest.filter((w) => w !== found && !DROP.has(w) && !pastWords.includes(w) && !inTarget(w));
  const tail = qualifier.length ? ` (${qualifier.join(" ")})` : "";
  const noun = target.join(" ");
  const phrase = past === "failed" ? `failed to ${qualifier.join(" ") || "update"} ${noun}` : `${past} ${noun}${tail}`;
  return phrase ? phrase[0]!.toUpperCase() + phrase.slice(1) : readableCode(action);
}

/** What a list shows by default: archived ones are left out (a list without the field is all live). */
export function liveOnly<T extends { archivedAt?: string | null }>(items: readonly T[]): T[] {
  return items.filter((i) => !i.archivedAt);
}

/** The page a target type opens, relative to the workspace, and the nav key that says whether the viewer may open that page; the others lead to the audit log. */
const TARGET_PAGE: Record<string, { page: string; key: string }> = { workflow: { page: "workflows", key: "workflows" }, rule: { page: "rules", key: "rules" } };
const AUDIT_PAGE = "settings/audit";

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** What the viewer may open: the pages (nav keys) and, for workflows, the ones the list returned to them (the Workflows page is open to every member, a workflow is not). */
export type RecentAccess = { pages: ReadonlySet<string>; workflowIds: ReadonlySet<string> };

/**
 * One line of Recent changes. The entry carries the actor's id, not a name: a name is shown only when the caller could list members
 * (`names`), otherwise "A member"; no actor is the system. `what` is a short phrase ("Created rule") and `on` is the thing's own name from the entry's data
 * (`name`, else `key`), empty when it has none. A link goes to the thing only when the viewer may open it (`access`), else to the audit log.
 */
export function recentRow(
  e: { action: string; targetType: string; targetId: string | null; actorId: string | null; data?: Record<string, unknown> },
  names: ReadonlyMap<string, string>,
  access: RecentAccess = { pages: new Set(), workflowIds: new Set() },
): { what: string; on: string; who: string; href: string } {
  const data = e.data ?? {};
  const name = text(data.name) ?? text(data.key);
  const target = e.targetType === "workflow_version" && text(data.workflowId) ? { page: "workflows", key: "workflows", id: text(data.workflowId)! } : TARGET_PAGE[e.targetType] && e.targetId ? { ...TARGET_PAGE[e.targetType]!, id: e.targetId } : null;
  const mayOpen = !!target && access.pages.has(target.key) && (target.key !== "workflows" || access.workflowIds.has(target.id));
  return {
    what: recentPhrase(e.action, e.targetType),
    on: name ?? "",
    who: e.actorId ? (names.get(e.actorId) ?? "A member") : "System",
    href: mayOpen ? `${target!.page}/${target!.id}` : AUDIT_PAGE,
  };
}
