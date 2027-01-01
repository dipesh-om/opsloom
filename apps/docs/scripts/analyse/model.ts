// Shape of apps/docs/data/traces.json. Names, paths and line numbers only: never data values.

export interface ModuleEntry {
  name: string;
  imports: string[];
}

export interface RouteEntry {
  method: string;
  path: string;
  controller: string;
  handler: string;
  /** `@UseGuards` classes as bare names, then gate decorators as `@Name(arg)`; class level first, deduped. */
  guards: string[];
  file: string;
  line: number;
}

export interface ServiceEntry {
  name: string;
  module: string;
  methods: string[];
  injects: string[];
  file: string;
}

export interface CallEntry {
  from: string;
  to: string;
  file: string;
  line: number;
}

export interface TableAccessEntry {
  at: string;
  table: string;
  op: 'read' | 'write';
  file: string;
  line: number;
}

export interface AsyncEntry {
  at: string;
  kind: 'outbox' | 'queue' | 'event' | 'scheduler' | 'engine';
  name: string;
  file: string;
  line: number;
}

/** One `{ provide: APP_GUARD, useExisting|useClass: X }` provider: where a global guard is registered. */
export interface GlobalGuardSite {
  guard: string;
  file: string;
  line: number;
}

export interface TraceModel {
  /** Global guards in registration order (APP_GUARD providers, modules in file order). */
  globalGuards: string[];
  globalGuardSites: GlobalGuardSite[];
  modules: ModuleEntry[];
  routes: RouteEntry[];
  services: ServiceEntry[];
  calls: CallEntry[];
  tableAccess: TableAccessEntry[];
  async: AsyncEntry[];
}

export interface AnalyseOptions {
  /** Path of the tsconfig that lists the sources (its include/exclude pick the files under `root`). */
  tsconfig: string;
  /** Directory that reported paths are relative to. Defaults to the enclosing git checkout, else `root`. */
  base?: string;
}

/** The marker recorded when a table name is not a string literal. */
export const DYNAMIC = '<dynamic>';
