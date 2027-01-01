import { createOTP } from '@better-auth/utils/otp';

export const STEP_MS = 30_000;

/** The TOTP code of the step `offset` steps from now (30 s steps). */
export const codeAt = (secret: string, offset: number): Promise<string> => createOTP(secret).hotp(Math.floor(Date.now() / STEP_MS) + offset);

/**
 * The enrolment code is the previous step's (S-1); the plugin accepts S'-1..S'+1 for the step S' it checks in. If the step ticks over between the code
 * being made and being checked, S' = S+1 and the code is refused with 401 (wb#733: the setup failed there, before any assertion). So the code is made only
 * when the step has more than this margin left; otherwise wait for the next step. A confirmation that takes longer than the margin still fails.
 */
export const STEP_MARGIN_MS = 5_000;

/** Waits until the current step has more than STEP_MARGIN_MS left (at once, most of the time). */
export const clearOfStepEdge = async (): Promise<void> => {
  const left = STEP_MS - (Date.now() % STEP_MS);
  if (left <= STEP_MARGIN_MS) await new Promise((r) => setTimeout(r, left + 50));
};

/** The code that confirms an enrolment, made right after the step edge is cleared: send it at once. */
export const enrolmentCode = async (secret: string): Promise<string> => {
  await clearOfStepEdge();
  return codeAt(secret, -1);
};
