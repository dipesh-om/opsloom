// Pure helpers for scripts/redis.mjs (Supabase reduction Q0, §14.2): names, ports and docker arguments of the
// per-track Redis sidecar. No process or docker access here.

export const LABEL_KEY = 'wb.redis-sidecar';
export const BASE_LABEL_KEY = 'wb.redis-sidecar.base';
export const IMAGE = 'redis:7';
// AOF everysec and noeviction mirror the production recommendation (§6.11); BullMQ needs noeviction.
export const REDIS_ARGS = ['redis-server', '--appendonly', 'yes', '--appendfsync', 'everysec', '--maxmemory-policy', 'noeviction'];

/** `wb-<dir>-redis`; a directory that already starts with `wb-` is not prefixed twice. Docker-safe characters only. */
export function containerName(dirName) {
  const slug = String(dirName).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) throw new Error('cannot derive a container name from an empty directory name');
  return `${slug.startsWith('wb-') ? slug : `wb-${slug}`}-redis`;
}

/** Port `<base>79` for a 3-digit port base in the track range 554-579. */
export function portForBase(base) {
  const s = String(base);
  if (!/^\d{3}$/.test(s) || Number(s) < 554 || Number(s) > 579) throw new Error(`port base must be 554-579, got "${base}"`);
  return Number(`${s}79`);
}

/** Arguments after `docker` for `run`. Bound to 127.0.0.1 only; the label marks the container as ours. */
export function runArgs({ name, port, base }) {
  return [
    'run', '-d', '--name', name,
    '--label', `${LABEL_KEY}=${name}`,
    '--label', `${BASE_LABEL_KEY}=${base}`,
    '-p', `127.0.0.1:${port}:6379`,
    '--restart', 'unless-stopped',
    IMAGE, ...REDIS_ARGS,
  ];
}

export const urlFor = (port) => `redis://127.0.0.1:${port}`;

/** True only when the container's label value says this script created it under this name. */
export function isOurs(labels, name) {
  return Boolean(labels) && labels[LABEL_KEY] === name;
}

/** The port base a container was created with when it differs from the requested one (a refusal message), else null. A container without the base label is not refused. */
export function baseConflict(labels, name, base) {
  const have = labels?.[BASE_LABEL_KEY];
  if (have === undefined || String(have) === String(base)) return null;
  return `refusing: container ${name} was created for port base ${have}, not ${base}; run "node scripts/redis.mjs down ${have}" first`;
}
