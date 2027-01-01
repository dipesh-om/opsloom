import { uuidv7 } from '@wb/types';
import type { Env } from '../../config/env';
import { GcsStorage, tableFilePath } from './storage.service';

type Policy = { expiration: string; conditions: unknown[] };

// Unmocked @google-cloud/storage: decodes the real signed POST policy (emulator mode signs with a throw-away key).
// What GCS checks is the form against the policy, so the test pins both: the exact conditions and the exact fields.
describe('[security] signed upload policy and form shape', () => {
  async function sign(mime = 'text/plain', maxBytes = 10) {
    const prev = process.env.STORAGE_EMULATOR_HOST;
    try {
      const env = { NODE_ENV: 'test', STORAGE_EMULATOR_HOST: 'http://127.0.0.1:1', GCS_BUCKET_TABLE_FILES: 'tb', GCS_BUCKET_INFLOW_IMPORTS: 'ib' } as unknown as Env;
      const path = tableFilePath(uuidv7(), uuidv7(), uuidv7(), 'a.txt');
      const dto = await new GcsStorage(env).signedUploadUrl('table-files', path, { maxBytes, mime });
      const policy = JSON.parse(Buffer.from(dto.fields.policy as string, 'base64').toString('utf8')) as Policy;
      return { dto, path, policy };
    } finally {
      if (prev === undefined) delete process.env.STORAGE_EMULATOR_HOST;
      else process.env.STORAGE_EMULATOR_HOST = prev;
    }
  }

  test('the form fields are exactly what the library signs, and the file part is the only thing the client adds', async () => {
    const { dto, path } = await sign();
    expect(Object.keys(dto.fields).sort()).toEqual(
      ['Content-Type', 'key', 'policy', 'x-goog-algorithm', 'x-goog-credential', 'x-goog-date', 'x-goog-signature'].sort(),
    );
    expect(dto.fields['Content-Type']).toBe('text/plain');
    expect(dto.fields.key).toBe(path);
    expect(dto.fields['x-goog-algorithm']).toBe('GOOG4-RSA-SHA256');
    expect(dto.method).toBe('POST');
  });

  test('every posted field (but the policy and its signature) has an exact-match condition, and no condition names a field that is not posted (bucket is the URL)', async () => {
    const { dto, policy } = await sign();
    const exact = policy.conditions.filter((c): c is Record<string, string> => typeof c === 'object' && c !== null && !Array.isArray(c));
    const exactNames = exact.flatMap((c) => Object.keys(c)).sort();
    const posted = Object.keys(dto.fields).filter((k) => k !== 'policy' && k !== 'x-goog-signature');
    expect(exactNames).toEqual([...posted, 'bucket'].sort());
    for (const c of exact) {
      const [k, v] = Object.entries(c)[0] as [string, string];
      if (k !== 'bucket') expect(dto.fields[k]).toBe(v);
    }
    expect(exact).toContainEqual({ bucket: 'tb' });
    expect(dto.url).toMatch(/\/tb\/?$/); // the bucket is the last path segment of the URL (prod: https://storage.googleapis.com/<bucket>/), not a posted field
  });

  test('size and type are pinned: Content-Type has exactly ONE condition (the field\'s), with the normalised value; GCS wants one condition per field', async () => {
    const { dto, policy } = await sign('Text/Plain; charset=UTF-8', 1234);
    expect(policy.conditions).toContainEqual(['content-length-range', 0, 1234]);
    expect(policy.conditions).toContainEqual({ 'Content-Type': 'text/plain' });
    expect(dto.fields['Content-Type']).toBe('text/plain');
    expect(policy.conditions.filter(Array.isArray)).toEqual([['content-length-range', 0, 1234]]);
    const onType = policy.conditions.filter((c) => JSON.stringify(c).includes('Content-Type'));
    expect(onType).toEqual([{ 'Content-Type': 'text/plain' }]);
  });

  test('no generation precondition: GCS answered a form with that field 400 InvalidPolicyDocument, so neither field nor condition is there', async () => {
    const { dto, policy } = await sign();
    expect(dto.fields).not.toHaveProperty('x-goog-if-generation-match');
    expect(JSON.stringify(policy.conditions)).not.toContain('generation');
  });

  test('the policy expires in about 15 minutes, as the DTO says', async () => {
    const { dto, policy } = await sign();
    expect(Math.abs(Date.parse(dto.expiresAt) - Date.now() - 15 * 60_000)).toBeLessThan(5_000);
    expect(policy.expiration).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });
});
