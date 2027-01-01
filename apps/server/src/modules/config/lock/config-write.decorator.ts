import { SetMetadata } from '@nestjs/common';

export const CONFIG_WRITE_KEY = 'wb:config-write';

/**
 * Marks a route that changes the workspace's CONFIGURATION (tables, columns, views, access, workflows, forms, functions, rules, reports, integrations, roles,
 * settings). In a locked workspace the global `ConfigLockInterceptor` refuses it with `403 config_locked` unless a break-glass unlock is running. Apply does not
 * go through controllers, so it is unaffected. Operational routes (rows, runs, transitions, comments) never carry it.
 */
export const ConfigWrite = (): MethodDecorator & ClassDecorator => SetMetadata(CONFIG_WRITE_KEY, true);
