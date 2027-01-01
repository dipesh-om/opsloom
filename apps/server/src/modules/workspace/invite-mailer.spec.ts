import { parseEnv } from '../../config/env';
import type { IdentityService } from '../identity/identity.service';
import { InviteMailer } from './invite-mailer';

const env = (extra: Record<string, string> = {}) =>
  parseEnv({
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/postgres',
    NODE_ENV: 'test',
    INTERNAL_TOKEN_SECRET: 'x'.repeat(32),
    BUILDER_URL: 'http://127.0.0.1:3001/',
    BETTER_AUTH_SECRET: 's'.repeat(32),
    AUTH_DB_URL: 'postgresql://wb_auth:x@h/postgres',
    ...extra,
  });
const link = 'http://127.0.0.1:3002/invite/tok';
const identity = (enabled: boolean, signInMagicLink = jest.fn().mockResolvedValue(undefined), mailEnabled = true) => ({ enabled, mailEnabled, signInMagicLink }) as unknown as IdentityService & { signInMagicLink: jest.Mock };

describe('[tenancy] InviteMailer', () => {
  test('identity disabled: nothing is sent, false', async () => {
    const id = identity(false);
    await expect(new InviteMailer(env(), id).send('a@example.com', link)).resolves.toBe(false);
    expect(id.signInMagicLink).not.toHaveBeenCalled();
  });

  test('no IdentityService at all (module absent): false', async () => {
    await expect(new InviteMailer(env()).send('a@example.com', link)).resolves.toBe(false);
  });

  test('identity enabled: Better Auth magic link with the builder callback', async () => {
    const id = identity(true);
    await expect(new InviteMailer(env(), id).send('a@example.com', link)).resolves.toBe(true);
    expect(id.signInMagicLink).toHaveBeenCalledWith('a@example.com', `http://127.0.0.1:3001/auth/callback?next=${encodeURIComponent(link)}`);
  });

  test('identity enabled without SMTP: nothing is sent, false, the admin shares the link on screen', async () => {
    const id = identity(true, undefined, false);
    await expect(new InviteMailer(env(), id).send('a@example.com', link)).resolves.toBe(false);
    expect(id.signInMagicLink).not.toHaveBeenCalled();
  });

  test('identity enabled and failing: false, never throws', async () => {
    const id = identity(true, jest.fn().mockRejectedValue(new Error('smtp down')));
    await expect(new InviteMailer(env(), id).send('a@example.com', link)).resolves.toBe(false);
  });
});
