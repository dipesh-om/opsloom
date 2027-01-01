export const MIN_REASON = 10;

/** True when a reason dialog may submit: a reason of at least 10 characters and, if asked, the exact typed text. */
export function canConfirm(reason: string, typed: string, requiredText?: string): boolean {
  return reason.trim().length >= MIN_REASON && (requiredText === undefined || typed === requiredText);
}
