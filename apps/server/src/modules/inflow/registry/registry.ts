import { Injectable } from '@nestjs/common';
import { type InflowConnectorManifest, InflowConnectorManifestSchema } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { parsePath } from '../runtime/json-path';
import type { InflowConnectorImpl } from './connector';
import { BUILTIN_MANIFESTS } from './manifests';

interface ManifestIssue {
  path: string;
  message: string;
}

const invalid = (key: unknown, issues: ManifestIssue[]): PlatformError =>
  new PlatformError('invalid_config', `Invalid connector manifest${typeof key === 'string' ? ` "${key}"` : ''}`, { issues });

function pathIssue(path: string | undefined, at: string, issues: ManifestIssue[]): void {
  if (path === undefined) return;
  try {
    parsePath(path);
  } catch (e) {
    issues.push({ path: at, message: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * `InflowConnectorManifestSchema` plus the cross-field rules: `page`/`offset`/`cursor` pagination need `param`,
 * `cursor` also needs `cursorPath`; record and cursor paths use the supported path syntax (runtime/json-path.ts);
 * stream keys are unique; `version` and `rateLimit.requestsPerMinute` are positive; `configSchema` is an object
 * schema; `secretPattern` compiles. Throws `invalid_config` with `details.issues` (`{path, message}[]`).
 */
export function validateManifest(m: unknown): InflowConnectorManifest {
  const parsed = InflowConnectorManifestSchema.safeParse(m);
  if (!parsed.success) {
    throw invalid(
      (m as { key?: unknown } | null)?.key,
      parsed.error.issues.map((i) => ({ path: ['$', ...i.path.map(String)].join('.'), message: i.message })),
    );
  }
  const man = parsed.data;
  const issues: ManifestIssue[] = [];
  if (!Number.isSafeInteger(man.version) || man.version < 1) issues.push({ path: '$.version', message: 'Must be a positive integer' });
  if (man.rateLimit && !(Number.isFinite(man.rateLimit.requestsPerMinute) && man.rateLimit.requestsPerMinute > 0)) {
    issues.push({ path: '$.rateLimit.requestsPerMinute', message: 'Must be greater than 0' });
  }
  if (man.configSchema.type !== 'object') issues.push({ path: '$.configSchema.type', message: 'The config schema must be an object schema' });
  if (man.secretPattern !== undefined) {
    try {
      new RegExp(man.secretPattern);
    } catch {
      issues.push({ path: '$.secretPattern', message: 'Not a valid regular expression' });
    }
  }
  if (man.streams.length === 0) issues.push({ path: '$.streams', message: 'At least one stream is required' });
  const seen = new Set<string>();
  man.streams.forEach((s, i) => {
    const at = `$.streams.${i}`;
    if (seen.has(s.key)) issues.push({ path: `${at}.key`, message: `Duplicate stream key "${s.key}"` });
    seen.add(s.key);
    const p = s.pagination;
    if ((p.kind === 'page' || p.kind === 'offset' || p.kind === 'cursor') && !p.param) {
      issues.push({ path: `${at}.pagination.param`, message: `Pagination "${p.kind}" needs a param` });
    }
    if (p.kind === 'cursor' && !p.cursorPath) issues.push({ path: `${at}.pagination.cursorPath`, message: 'Pagination "cursor" needs a cursorPath' });
    pathIssue(s.recordPath, `${at}.recordPath`, issues);
    pathIssue(p.cursorPath, `${at}.pagination.cursorPath`, issues);
  });
  if (issues.length > 0) throw invalid(man.key, issues);
  return man;
}

/**
 * A connector known only by its manifest: `webhook` and `csv` are pushed or uploaded, never pulled; `rest` is a
 * placeholder until Task 10 registers `RestConnector`, which replaces it.
 */
function manifestOnly(manifest: InflowConnectorManifest): InflowConnectorImpl {
  const refuse = async (): Promise<never> => {
    throw new PlatformError('invalid_config', `Connector "${manifest.key}" does not fetch pages`, { connectorKey: manifest.key });
  };
  return { manifest, fetchPage: refuse, test: refuse };
}

/** The connectors this server knows. Built-in manifests are present from construction; E (rest) and H register impls. */
@Injectable()
export class InflowRegistry {
  readonly #impls = new Map<string, InflowConnectorImpl>();
  readonly #placeholders = new WeakSet<InflowConnectorImpl>();

  constructor() {
    for (const m of BUILTIN_MANIFESTS) {
      const impl = manifestOnly(validateManifest(m));
      this.#placeholders.add(impl);
      this.#impls.set(m.key, impl);
    }
  }

  /** Validates the manifest; a key may be registered once (replacing a built-in placeholder is allowed). */
  register(impl: InflowConnectorImpl): void {
    const manifest = validateManifest(impl.manifest);
    const existing = this.#impls.get(manifest.key);
    if (existing && !this.#placeholders.has(existing)) {
      throw new PlatformError('conflict', `Connector "${manifest.key}" is already registered`, { connectorKey: manifest.key });
    }
    this.#impls.set(manifest.key, impl);
  }

  /** Throws `not_found` for an unknown key. */
  get(key: string): InflowConnectorImpl {
    const impl = this.#impls.get(key);
    if (!impl) throw new PlatformError('not_found', `Unknown connector "${key}"`, { connectorKey: key });
    return impl;
  }

  /** Every registered manifest, sorted by key. */
  manifests(): InflowConnectorManifest[] {
    return [...this.#impls.values()].map((i) => i.manifest).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
}
