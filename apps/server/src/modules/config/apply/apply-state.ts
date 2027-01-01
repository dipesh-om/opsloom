import type { PackageModel } from '@wb/config-format';
import type { ApplyWarning, ApplyWebhook } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import type { PostCommit } from '../../../common/post-commit';

/** The ids of the sync of an inflow and of its connection. */
export interface InflowIds { syncId: string; connectionId: string }

/** A step an applier queued to run after the live changes of the pass (it needs objects a later change creates). */
export type Step = () => Promise<void>;

/**
 * What one attempt of an apply knows while it runs, private to that attempt (a `withDdl` retry makes a new one, so nothing a rolled back
 * attempt learned or queued survives). Keys of the package resolve to the ids of the objects the workspace holds (the ones that were there
 * and the ones this pass created), so an applier names an object by its key and never by an id the package cannot carry.
 *
 * `pins` are the version ids the forms, functions and rules this pass published, by key: a workflow published later in the pass pins exactly those.
 * `connectors` and `operations` (`connector.operation`) hold the ids of the objects the workspace has; `inflows` those of each inflow's sync and connection.
 * `webhooks` are the webhook endpoints the pass made or changed (`{kind, key, url, status, secretSet}`; never a secret). `post` is work for after the commit: the caller runs it once.
 */
export interface ApplyState {
  desired: PackageModel;
  current: PackageModel;
  ids: { tables: Map<string, string>; columns: Map<string, string>; modules: Map<string, string>; forms: Map<string, string>; functions: Map<string, string>; rules: Map<string, string>; connectors: Map<string, string>; operations: Map<string, string>; inflows: Map<string, InflowIds> };
  pins: { forms: Map<string, string>; functions: Map<string, string>; rules: Map<string, string> };
  /** Columns moved to a free key before their own rename (`table.originalKey` to column id). */
  parked: Map<string, string>;
  post: PostCommit[];
  webhooks: ApplyWebhook[];
  /** What the apply says beside its result (codes and keys only): a binding that auto-starts runs, a schedule left paused. */
  warnings: ApplyWarning[];
  /** Steps to run after the live changes, in the order they were queued. */
  later: Step[];
  /** Steps to run once the removals are done (the rows pass: a removed rows file is a removal too, and the removals of every table are judged together). */
  final: Step[];
  tableId(key: string): string;
  columnId(table: string, column: string): string;
  moduleId(key: string): string;
  addPost(list: readonly PostCommit[]): void;
  defer(step: Step): void;
  /** Queues `step` unless a step with the same `key` was queued already in this pass. */
  deferOnce(key: string, step: Step): void;
  /** Queues `step` for the end of the apply (after the removals) unless a step with the same `key` was queued already. */
  deferFinal(key: string, step: Step): void;
  /** Runs the queued steps in order, each once, including those a step queues while running. */
  runLater(): Promise<void>;
  /** Runs the end-of-apply steps (and whatever they queue with `defer`). */
  runFinal(): Promise<void>;
}

const unknownRef = (kind: string, key: string): PlatformError => new PlatformError('invalid_config', 'The package refers to an object the workspace does not have', { reason: 'unknown_reference', kind, key });

export function createApplyState(init: { desired: PackageModel; current: PackageModel }): ApplyState {
  const once = new Set<string>();
  const st: ApplyState = {
    desired: init.desired,
    current: init.current,
    ids: { tables: new Map(), columns: new Map(), modules: new Map(), forms: new Map(), functions: new Map(), rules: new Map(), connectors: new Map(), operations: new Map(), inflows: new Map() },
    pins: { forms: new Map(), functions: new Map(), rules: new Map() },
    parked: new Map(),
    post: [],
    webhooks: [],
    warnings: [],
    later: [],
    final: [],
    tableId(key) {
      const id = st.ids.tables.get(key);
      if (id === undefined) throw unknownRef('table', key);
      return id;
    },
    columnId(table, column) {
      const id = st.ids.columns.get(`${table}.${column}`);
      if (id === undefined) throw unknownRef('column', `${table}.${column}`);
      return id;
    },
    moduleId(key) {
      const id = st.ids.modules.get(key);
      if (id === undefined) throw unknownRef('module', key);
      return id;
    },
    addPost(list) {
      st.post.push(...list);
    },
    defer(step) {
      st.later.push(step);
    },
    deferOnce(key, step) {
      if (once.has(key)) return;
      once.add(key);
      st.later.push(step);
    },
    deferFinal(key, step) {
      if (once.has(key)) return;
      once.add(key);
      st.final.push(step);
    },
    async runLater() {
      while (st.later.length > 0) await st.later.shift()!();
    },
    async runFinal() {
      while (st.final.length > 0) await st.final.shift()!();
      await st.runLater();
    },
  };
  return st;
}
