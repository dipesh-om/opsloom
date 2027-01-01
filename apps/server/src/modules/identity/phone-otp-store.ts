import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';

// CE-A1: the one-time codes. Better Auth's own phone-number routes keep the code in clear text with a per-code try budget, so we
// issue and check codes ourselves (`send-otp` is answered by the before-hook, `verifyOTP` is this store). Only an HMAC of the
// code is kept (server secret + a per-code salt + the number), the check is constant-time, and a successful check consumes the
// code in the same transaction that read it, so two concurrent verifies cannot both pass.

/** Per code: 3 tries. Per number, across codes and client IPs: 5 failures lock the number for 15 minutes; 3 codes per 15 minutes. */
export const OTP_LIMITS = { tries: 3, failuresBeforeLock: 5, lockMinutes: 15, sendsPerWindow: 3, sendWindowMinutes: 15 } as const;

export class PhoneOtpStore {
  constructor(
    private readonly pool: Pool,
    private readonly secret: string,
    private readonly lifetimeSeconds: number,
    private readonly codeLength: number,
  ) {}

  #hash(phone: string, salt: string, code: string): Buffer {
    return createHmac('sha256', this.secret).update(`${phone}\n${salt}\n${code}`).digest();
  }

  /** A fresh code for `phone`, or null when the number is locked or has used its sends (the caller then answers as if it had sent). */
  async issue(phone: string): Promise<{ code: string; salt: string } | null> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query('insert into identity.phone_otps (phone) values ($1) on conflict do nothing', [phone]);
      const { rows } = await c.query<{ sends: number; window_open: boolean; locked: boolean }>(
        `select sends, send_window_start > now() - make_interval(mins => $2) as window_open, coalesce(locked_until > now(), false) as locked
           from identity.phone_otps where phone = $1 for update`,
        [phone, OTP_LIMITS.sendWindowMinutes],
      );
      const r = rows[0];
      const sends = r.window_open ? r.sends : 0;
      if (r.locked || sends >= OTP_LIMITS.sendsPerWindow) {
        await c.query('commit');
        return null;
      }
      const code = String(randomInt(0, 10 ** this.codeLength)).padStart(this.codeLength, '0');
      const salt = randomBytes(16).toString('hex');
      await c.query(
        `update identity.phone_otps
            set salt = $2, code_hash = $3, expires_at = now() + make_interval(secs => $4), tries = 0, sends = $5,
                send_window_start = case when $6 then send_window_start else now() end, updated_at = now()
          where phone = $1`,
        [phone, salt, this.#hash(phone, salt, code).toString('hex'), this.lifetimeSeconds, sends + 1, r.window_open],
      );
      await c.query('commit');
      return { code, salt };
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  /** True when `code` is the live code of `phone`; the code is then spent. Every other outcome is a plain false. */
  async consume(phone: string, code: string): Promise<boolean> {
    if (typeof code !== 'string' || !/^\d+$/.test(code) || code.length !== this.codeLength) return false;
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      const { rows } = await c.query<{ salt: string; code_hash: string; live: boolean; locked: boolean }>(
        `select salt, code_hash, expires_at > now() as live, coalesce(locked_until > now(), false) as locked
           from identity.phone_otps where phone = $1 and code_hash is not null for update`,
        [phone],
      );
      const r = rows[0];
      if (!r || !r.live || r.locked) {
        await c.query('commit');
        return false;
      }
      const ok = timingSafeEqual(this.#hash(phone, r.salt, code), Buffer.from(r.code_hash, 'hex'));
      if (ok) {
        await c.query('update identity.phone_otps set code_hash = null, salt = null, tries = 0, fails = 0, updated_at = now() where phone = $1', [phone]);
      } else {
        await c.query(
          `update identity.phone_otps
              set tries = tries + 1, updated_at = now(),
                  locked_until = case when fails + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end,
                  fails = case when fails + 1 >= $2 then 0 else fails + 1 end,
                  code_hash = case when tries + 1 >= $4 or fails + 1 >= $2 then null else code_hash end
            where phone = $1`,
          [phone, OTP_LIMITS.failuresBeforeLock, OTP_LIMITS.lockMinutes, OTP_LIMITS.tries],
        );
      }
      await c.query('commit');
      return ok;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }
}
