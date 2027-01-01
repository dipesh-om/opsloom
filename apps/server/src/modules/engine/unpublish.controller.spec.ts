import { METHOD_METADATA, PATH_METADATA, HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { UnpublishPreviewSchema, UnpublishWorkflowVersionRequestSchema, UnpublishWorkflowVersionResultSchema } from '@wb/types';
import { CONTRACT_KEY } from '../../common/contract';
import { CONFIG_WRITE_KEY } from '../config/lock/config-write.decorator';
import { TENANT_ROUTE_KEY } from '../tenant/tenant.decorators';
import { BindingsController } from './bindings.controller';

const proto = BindingsController.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
const meta = (name: string) => ({
  path: Reflect.getMetadata(PATH_METADATA, proto[name]) as string,
  method: Reflect.getMetadata(METHOD_METADATA, proto[name]) as number,
  status: Reflect.getMetadata(HTTP_CODE_METADATA, proto[name]) as number | undefined,
  contract: Reflect.getMetadata(CONTRACT_KEY, proto[name]) as { body?: unknown; response?: unknown } | undefined,
  tenant: Reflect.getMetadata(TENANT_ROUTE_KEY, proto[name]) as unknown,
  configWrite: Reflect.getMetadata(CONFIG_WRITE_KEY, proto[name]) as boolean | undefined,
});

describe('[workflows] unpublish routes metadata', () => {
  test('POST workflow-versions/:id/unpublish: 200, body and response contracts, tenant from the version, a config write', () => {
    const m = meta('unpublish');
    expect(m.path).toBe('workflow-versions/:id/unpublish');
    expect(m.method).toBe(1); // RequestMethod.POST
    expect(m.status).toBe(200);
    expect(m.contract?.body).toBe(UnpublishWorkflowVersionRequestSchema);
    expect(m.contract?.response).toBe(UnpublishWorkflowVersionResultSchema);
    expect(m.tenant).toEqual({ kind: 'workflow_version', param: 'id' });
    expect(m.configWrite).toBe(true);
  });
  test('GET workflow-versions/:id/unpublish-preview: response contract, tenant from the version, not a config write', () => {
    const m = meta('unpublishPreview');
    expect(m.path).toBe('workflow-versions/:id/unpublish-preview');
    expect(m.method).toBe(0); // RequestMethod.GET
    expect(m.contract?.response).toBe(UnpublishPreviewSchema);
    expect(m.contract?.body).toBeUndefined();
    expect(m.tenant).toEqual({ kind: 'workflow_version', param: 'id' });
    expect(m.configWrite).toBeUndefined();
  });
});
