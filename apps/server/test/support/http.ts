import type { Test } from 'supertest';
import type { SuperTestAgent } from './app';
import { type SeedUser, tokenFor } from './tokens';

// 02-interfaces.md §10: authenticated requests against the app of the current test file.

let current: SuperTestAgent | null = null;

/** Called by `createTestApp` (the latest app of the test file receives `as(…)` requests); null on close. */
export function bindHttp(agent: SuperTestAgent | null): void {
  current = agent;
}

/** The unauthenticated agent of the current test app. */
export function http(): SuperTestAgent {
  if (!current) throw new Error('no test app: call createTestApp() in beforeAll first');
  return current;
}

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';
export type AuthedAgent = Record<HttpMethod, (path: string) => Test>;

/**
 * Requests as a seed user: `await as('alice').get('/v1/workspaces')`. The bearer token (real password sign-in,
 * cached by `tokenFor`) is attached when the request is awaited, so the usual supertest chain (`.send`, `.set`,
 * `.query`) works unchanged.
 */
export function as(user: SeedUser): AuthedAgent {
  const make = (method: HttpMethod) => (path: string): Test => {
    const req = http()[method](path);
    const then = req.then.bind(req);
    // defer the request until the token is known
    req.then = ((onFulfilled, onRejected) =>
      tokenFor(user).then((token) => {
        req.set('authorization', `Bearer ${token}`);
        return then(onFulfilled, onRejected);
      }, onRejected)) as Test['then'];
    return req;
  };
  return { get: make('get'), post: make('post'), put: make('put'), patch: make('patch'), delete: make('delete') };
}
