import { Logger } from '@nestjs/common';
import type { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import type { Env } from '../../config/env';
import { PlatformModule } from './platform.module';

// The empty discovery stub ends in assertPlatformRoutes' own error, so reaching it proves the earlier production checks passed.
const PAST_THE_CHECKS = /invalid_platform_route/;
const build = (env: Partial<Env>) =>
  new PlatformModule({ getControllers: () => [] } as unknown as DiscoveryService, {} as MetadataScanner, {} as Reflector, env as Env);

describe('[platform-admin] PlatformModule startup (unit)', () => {
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  beforeEach(() => warn.mockClear());

  it('production with PLATFORM_REQUIRE_AAL2 off boots with a warning (W1 decision, admin 2FA is a follow-up)', () => {
    expect(() => build({ NODE_ENV: 'production', PLATFORM_REQUIRE_AAL2: false, WORKSPACE_PURGE_GRACE: 86_400 }).onApplicationBootstrap()).toThrow(PAST_THE_CHECKS);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('PLATFORM_REQUIRE_AAL2 is not "true" in production'));
  });

  it('production with it on does not warn; the purge-grace floor still refuses', () => {
    expect(() => build({ NODE_ENV: 'production', PLATFORM_REQUIRE_AAL2: true, WORKSPACE_PURGE_GRACE: 86_400 }).onApplicationBootstrap()).toThrow(PAST_THE_CHECKS);
    expect(warn).not.toHaveBeenCalled();
    expect(() => build({ NODE_ENV: 'production', PLATFORM_REQUIRE_AAL2: true, WORKSPACE_PURGE_GRACE: 60 }).onApplicationBootstrap()).toThrow(/WORKSPACE_PURGE_GRACE/);
  });
});
