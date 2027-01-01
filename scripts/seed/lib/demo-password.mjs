// The seed users' password (sign-in in api.mjs, the live restore hash in live-password-hash.mjs). Local dev stacks use the public
// `password123` that db/seed.dev.sql hashes; a live run must name a private file in SEED_DEMO_PASSWORD_FILE. The password is never
// printed, logged or put in an error message.
import fs from 'node:fs';

export const DEV_PASSWORD = 'password123';

/** Reads the password from `file`: a regular file owned by the caller, mode 0400 or 0600, one non-empty line (the trailing newline is dropped). */
export function readDemoPasswordFile(file, { fs: f = fs, uid = process.getuid?.() } = {}) {
  if (!file) throw new Error('SEED_DEMO_PASSWORD_FILE is empty');
  let st;
  try {
    if (f.lstatSync(file).isSymbolicLink()) throw new Error('symlink');
    st = f.statSync(file);
  } catch {
    throw new Error('SEED_DEMO_PASSWORD_FILE cannot be read (does it exist?)');
  }
  if (!st.isFile()) throw new Error('SEED_DEMO_PASSWORD_FILE is not a regular file');
  const mode = st.mode & 0o777;
  if (mode !== 0o400 && mode !== 0o600) throw new Error(`SEED_DEMO_PASSWORD_FILE must be mode 0400 or 0600 (it is ${mode.toString(8).padStart(4, '0')}): chmod 0400 it`);
  if (uid !== undefined && st.uid !== uid) throw new Error('SEED_DEMO_PASSWORD_FILE is not owned by the current user');
  const text = f.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  if (!text.trim()) throw new Error('SEED_DEMO_PASSWORD_FILE is empty');
  if (text === DEV_PASSWORD) throw new Error('SEED_DEMO_PASSWORD_FILE holds the public dev password: choose a private one');
  if (/[\r\n]/.test(text)) throw new Error('SEED_DEMO_PASSWORD_FILE must hold the password on one line');
  return text;
}

/** The file's password when SEED_DEMO_PASSWORD_FILE is set; else the public dev password, except on the shared (live) ports, which require the file. */
export function demoPassword(env = process.env, opts) {
  if (env.SEED_DEMO_PASSWORD_FILE) return readDemoPasswordFile(env.SEED_DEMO_PASSWORD_FILE, opts);
  if (env.SEED_ALLOW_SHARED_PORT === '1') throw new Error('SEED_ALLOW_SHARED_PORT=1 (live) needs SEED_DEMO_PASSWORD_FILE: a live run never uses the public dev password');
  return DEV_PASSWORD;
}
