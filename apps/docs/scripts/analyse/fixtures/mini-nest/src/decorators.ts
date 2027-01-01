export const Public = (): MethodDecorator & ClassDecorator => () => {};
export const TenantWorkspace = (_param = 'ws'): MethodDecorator & ClassDecorator => () => {};
export const RequirePermission = (_perm: string): MethodDecorator & ClassDecorator => () => {};
export const RequireAnyPermission = (..._perms: string[]): MethodDecorator & ClassDecorator => () => {};
