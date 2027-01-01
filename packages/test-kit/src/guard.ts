import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { KitAssertionError } from './redact.ts';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Origin of environments/prod.yaml `server`, or null when there is none. */
export function prodServerOf(pkgDir: string): string | null {
  const url = prodUrlOf(pkgDir);
  return url === null ? null : url.origin;
}

function prodUrlOf(pkgDir: string): URL | null {
  try {
    const doc = parse(readFileSync(join(pkgDir, 'environments', 'prod.yaml'), 'utf8')) as { server?: unknown } | null;
    return typeof doc?.server === 'string' ? new URL(doc.server) : null;
  } catch {
    return null;
  }
}

/** Credentials only go to loopback or an explicitly allowed host. */
export function assertTestHost(url: string, opts: { allowedHosts: readonly string[] }): void {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new KitAssertionError('host_refused', { reason: 'scheme' });
    host = u.hostname.toLowerCase();
  } catch (e) {
    if (e instanceof KitAssertionError) throw e;
    throw new KitAssertionError('host_refused', { reason: 'bad_url' });
  }
  if (LOOPBACK.has(host) || opts.allowedHosts.some((h) => h.toLowerCase() === host)) return;
  throw new KitAssertionError('host_refused', { host });
}

export function assertNotProd(envName: string, serverUrl: string, pkgDir: string): void {
  if (envName.toLowerCase() === 'prod') throw new KitAssertionError('prod_refused', { reason: 'env' });
  const prod = prodUrlOf(pkgDir);
  let host: string | null = null;
  try {
    host = new URL(serverUrl).hostname.toLowerCase();
  } catch {
    /* an unparsable server is refused by assertTestHost */
  }
  if (prod !== null && host === prod.hostname.toLowerCase()) throw new KitAssertionError('prod_refused', { reason: 'server' });
}
