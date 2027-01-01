import { AccessService } from './access.service';
import { actorFixture } from './scope/fixtures';

// SP-CB-11: only a plain user with a view grant can have a row scope decided by a report; every other actor is "unknown",
// which the report reader treats as not covered (refused). These return before any database access.
describe('[access] viewScopesIn refuses non-user actors', () => {
  const svc = Object.create(AccessService.prototype) as AccessService;
  const tx = {} as never;
  const table = '0190a000-0000-7000-8000-0000000000b1';
  test.each([
    ['an API key', actorFixture({ kind: 'api_key' as never })],
    ['a system actor', actorFixture({ kind: 'system' as never, userId: null })],
    ['an owner', actorFixture({ roles: ['owner'] })],
    ['a break-glass session', actorFixture({ breakGlass: { grantId: 'g', expiresAt: '2030-01-01T00:00:00Z', includeHidden: true, includeHiddenState: 'approved' } })],
  ])('%s is unknown', async (_n, actor) => {
    await expect(svc.viewScopesIn(tx, actor, table)).resolves.toEqual({ kind: 'unknown' });
  });
});
