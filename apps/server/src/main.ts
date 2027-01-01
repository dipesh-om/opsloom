import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ENV, type Env, parseEnv } from './config/env';
import { identityKeyInitConfig } from './modules/identity/identity.config';
import { initIdentityKey } from './modules/identity/key-init';
import { listen } from './listen';
import { configureApp } from './setup';

async function bootstrap(): Promise<void> {
  // Names this process in VM memory alerts (the Next apps set wb-next-<app>).
  process.title = 'wb-server';
  // Local convenience: apps/server/.env (gitignored). Real environments set variables directly; they win.
  if (existsSync('.env')) process.loadEnvFile('.env');
  // (Supabase reduction A2, spec 15.6) IDENTITY_KEY_INIT=true: create the one ES256 key in identity.jwks and exit
  const keyInit = identityKeyInitConfig(parseEnv(process.env));
  if (keyInit) {
    // exits 0 on every start while the flag is set: a unit that keeps it never serves
    console.warn('WARNING: IDENTITY_KEY_INIT=true is a one-shot bootstrap. This process exits now and will exit on every start until the flag is removed from the environment.');
    const r = await initIdentityKey(keyInit);
    console.log(r.created ? `identity key created (${r.keys} key)` : `identity key already present (${r.keys} key)`);
    return;
  }
  const app = await NestFactory.create(AppModule, { bodyParser: false, bufferLogs: true });
  configureApp(app);
  const env = app.get<Env>(ENV);
  await listen(app, env);
  Logger.log(`listening on ${env.LISTEN_HOST ?? 'every address'}, port ${env.PORT}`, 'Bootstrap');
}

void bootstrap();
