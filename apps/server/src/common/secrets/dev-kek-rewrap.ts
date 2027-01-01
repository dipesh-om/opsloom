import { randomBytes } from 'node:crypto';
import type { DbService } from '../../db/db.service';
import { dekAad, type KekProvider } from './kek-provider';
import type { KeyRow, KeyStore } from './key-store';
import { LocalKekProvider } from './local-kek.provider';
import { DEV_LOCAL_KEK_HEX } from './local-key';

/** The `kek_name` the dev KEK (and any `local` KEK) stamps; it is the same string as a live deployment's local key. */
const LOCAL_NAME = 'local:v1';
/** nonce(12) + tag(16): the smallest blob the local wrap format can hold. */
const MIN_WRAPPED = 28;

/**
 * Opens DEKs that the public dev KEK wrapped. It has no wrap method on purpose: nothing can seal new data under the
 * public key through it. Not registered in `SecretsModule`; only the rewrap CLI builds one.
 */
export class DevKekUnwrapper {
  readonly #kek = new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'development');
  /** Throws `DevKekAuthError` when a well-formed blob does not authenticate under the dev key (it was wrapped by another key). */
  async unwrap(wrapped: Buffer, aad: Buffer): Promise<Buffer> {
    if (wrapped.length < MIN_WRAPPED) throw new Error('wrapped DEK is truncated');
    try {
      return await this.#kek.unwrap(wrapped, aad, LOCAL_NAME);
    } catch {
      throw new DevKekAuthError();
    }
  }
}

/** The dev key could not authenticate a well-formed blob: the proof that a blob was not wrapped by the dev key. */
export class DevKekAuthError extends Error {
  constructor() {
    super('not wrapped by the dev key');
    this.name = 'DevKekAuthError';
  }
}

/** A refusal to run. Its message is fixed text (no key material), so a caller may print it. */
export class DevKekRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DevKekRefusal';
  }
}

export interface DevRewrapResult {
  workspaces: number;
  rewrapped: number;
  alreadyTarget: number;
  failed: { workspaceId: string; version: number }[];
}

export interface DevRewrapOptions {
  db: DbService;
  store: KeyStore;
  target: KekProvider;
  dev: DevKekUnwrapper;
  dryRun: boolean;
  requestId: string;
  /** The workspaces that hold a DEK. The caller lists them (no tenant-checked query lists them across workspaces). */
  workspaces: string[];
}

const REFUSED = 'target KEK is the public dev key: refusing';
/** `version` of a failed entry when the workspace's keys could not be listed at all. */
export const NO_VERSION = -1;

/**
 * Fails closed: refuses unless the target demonstrably is NOT the public dev key.
 * 1. Positive control: a known-answer wrap made with the dev key must open with `dev`. If it does not, the dev unwrapper
 *    is broken and a later "cannot open" would prove nothing, so it refuses.
 * 2. A fresh DEK-sized value is wrapped by the target and `dev` is asked to open it. Only an authentication failure
 *    (`DevKekAuthError`) shows "not the dev key"; success, any other error, or a probe that cannot run refuses. An
 *    inconclusive probe refuses even when the target's name differs from the dev name.
 */
async function assertTargetIsNotDevKey(target: KekProvider, dev: DevKekUnwrapper): Promise<void> {
  const control = randomBytes(32);
  const probe = randomBytes(32);
  const ctlAad = Buffer.from('wb:dek:dev-kek-selftest:0', 'utf8');
  const aad = Buffer.from('wb:dek:dev-kek-probe:0', 'utf8');
  let opened: Buffer | null = null;
  try {
    try {
      const known = await new LocalKekProvider(DEV_LOCAL_KEK_HEX, 'development').wrap(control, ctlAad);
      opened = await dev.unwrap(known.wrapped, ctlAad);
      if (!opened.equals(control)) throw new Error('self-test mismatch');
    } catch {
      throw new DevKekRefusal(`${REFUSED} (the dev-key self-test failed)`);
    } finally {
      opened?.fill(0);
      opened = null;
    }
    let wrapped: Buffer;
    try {
      wrapped = (await target.wrap(probe, aad)).wrapped;
    } catch {
      throw new DevKekRefusal(`${REFUSED} (the probe could not run)`);
    }
    try {
      opened = await dev.unwrap(wrapped, aad);
    } catch (e) {
      if (e instanceof DevKekAuthError) return; // the dev key cannot authenticate what the target wrapped: another key
      throw new DevKekRefusal(`${REFUSED} (the probe was inconclusive)`);
    }
    throw new DevKekRefusal(REFUSED);
  } finally {
    control.fill(0);
    probe.fill(0);
    opened?.fill(0);
  }
}

/**
 * Moves every DEK that the public dev KEK wrapped to the target KEK. A dump built on a dev box stores those DEKs with
 * `kek_name` `local:v1`, the same name a local live key carries, so the name cannot tell them apart: each DEK is tried
 * with the target first (already done: left alone), else with the dev key, then wrapped by the target and stored.
 * One transaction per workspace; a DEK neither key opens fails its workspace (no row of it changes) and the others go on.
 * Results and errors carry ids and counts only, never key or wrapped-DEK bytes.
 */
export async function rewrapDevDeks(o: DevRewrapOptions): Promise<DevRewrapResult> {
  await assertTargetIsNotDevKey(o.target, o.dev);
  const out: DevRewrapResult = { workspaces: 0, rewrapped: 0, alreadyTarget: 0, failed: [] };
  for (const raw of o.workspaces) {
    const ws = raw.toLowerCase();
    out.workspaces++;
    const versions: number[] = [];
    let already = 0;
    try {
      const r = await o.db.withWorker(ws, o.requestId, async (tx) => {
        const rows = await o.store.list(tx, ws);
        versions.push(...rows.map((k) => k.version));
        const plan: { version: number; wrapped: Buffer; kekName: string }[] = [];
        const failed: number[] = [];
        const counted: number[] = [];
        for (const row of rows) {
          const aad = dekAad(ws, row.version);
          let dek: Buffer | null = null;
          try {
            try {
              dek = await o.target.unwrap(row.wrappedDek, aad, row.kekName);
              counted.push(row.version);
              continue;
            } catch {
              // not the target's: try the dev key
            }
            try {
              dek = await o.dev.unwrap(row.wrappedDek, aad);
              const w = await o.target.wrap(dek, aad);
              const back = await o.target.unwrap(w.wrapped, aad, w.kekName); // the new wrap must open before it replaces anything
              const same = back.equals(dek);
              back.fill(0);
              if (!same) throw new Error('mismatch');
              plan.push({ version: row.version, wrapped: w.wrapped, kekName: w.kekName });
            } catch {
              failed.push(row.version);
            }
          } finally {
            dek?.fill(0);
          }
        }
        // All or nothing per workspace: one DEK that cannot be moved leaves every row of the workspace as it was
        already = counted.length;
        if (failed.length > 0) return { failed, rewrapped: 0 };
        if (!o.dryRun && plan.length > 0) {
          // The store has no compare-and-swap and a definer function cannot be locked from here (no migration): re-read just
          // before writing and fail the workspace if a concurrent change touched any DEK since the plan was made
          const again = await o.store.list(tx, ws);
          if (!sameKeys(rows, again)) return { failed: rows.map((k) => k.version), rewrapped: 0 };
          for (const p of plan) await o.store.rewrap(tx, ws, p.version, p.wrapped, p.kekName);
        }
        return { failed, rewrapped: plan.length };
      });
      out.alreadyTarget += already;
      if (r.failed.length > 0) for (const version of r.failed) out.failed.push({ workspaceId: ws, version });
      else out.rewrapped += r.rewrapped;
    } catch {
      // the transaction rolled back (a store or database error): the whole workspace is reported, nothing of it changed
      // already-target DEKs of the workspace stay counted; a list error has no version, so it is reported as NO_VERSION (-1)
      out.alreadyTarget += already;
      for (const version of versions.length > 0 ? versions : [NO_VERSION]) out.failed.push({ workspaceId: ws, version });
    }
  }
  return out;
}

function sameKeys(a: KeyRow[], b: KeyRow[]): boolean {
  if (a.length !== b.length) return false;
  const by = new Map(b.map((k) => [k.version, k]));
  return a.every((k) => {
    const x = by.get(k.version);
    return !!x && x.wrappedDek.equals(k.wrappedDek) && x.kekName === k.kekName && (x.retiredAt?.getTime() ?? null) === (k.retiredAt?.getTime() ?? null);
  });
}
