import type { INestApplication } from '@nestjs/common';
import type { Env } from './config/env';

/**
 * Starts the HTTP server on `PORT`. With `LISTEN_HOST` set it binds that address only (a development or test server gets
 * 127.0.0.1 from `parseEnv`); unset, it binds every address, which is what production behind its proxy has always done.
 */
export async function listen(app: Pick<INestApplication, 'listen'>, env: Pick<Env, 'PORT' | 'LISTEN_HOST'>): Promise<void> {
  if (env.LISTEN_HOST === undefined) await app.listen(env.PORT);
  else await app.listen(env.PORT, env.LISTEN_HOST);
}
