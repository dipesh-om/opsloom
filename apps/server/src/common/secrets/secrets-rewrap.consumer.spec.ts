import type { QueueMessage } from '@wb/types';
import type { JobContext } from '../../modules/jobs/consumer.decorator';
import { SecretsRewrapConsumer, SECRETS_REWRAP_KIND } from './secrets-rewrap.consumer';
import type { SecretsAdminService } from './secrets-admin.service';

const WS = '11111111-1111-4111-8111-111111111111';
const msg = (kind: string): QueueMessage => ({ kind, workspaceId: WS, payload: {} }) as unknown as QueueMessage;

describe('[security] SecretsRewrapConsumer', () => {
  it('re-wraps the message workspace in the job transaction', async () => {
    const rewrap = jest.fn().mockResolvedValue(2);
    const c = new SecretsRewrapConsumer({ rewrap } as unknown as SecretsAdminService);
    const tx = {};
    await expect(c.handle(msg(SECRETS_REWRAP_KIND), { tx } as unknown as JobContext)).resolves.toEqual({ rewrapped: 2 });
    expect(rewrap).toHaveBeenCalledWith(tx, WS);
  });

  it('ignores other kinds', async () => {
    const rewrap = jest.fn();
    const c = new SecretsRewrapConsumer({ rewrap } as unknown as SecretsAdminService);
    await expect(c.handle(msg('other'), { tx: {} } as unknown as JobContext)).resolves.toBeUndefined();
    expect(rewrap).not.toHaveBeenCalled();
  });
});
