import type { NextFunction, Request, Response } from 'express';

/**
 * The one switch from Report-Only to enforced for the API's Content-Security-Policy. Default report-only: set
 * CSP_ENFORCE=true after a clean week of reports (the same flag the Next apps read; docs/operations/security-headers.md).
 */
export const CSP_ENFORCE_DEFAULT = false;

export function cspEnforced(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return CSP_ENFORCE_DEFAULT;
}

/** A JSON API renders nothing, so the policy is `default-src 'none'`; `frame-ancestors` is ignored in Report-Only, so it is also sent enforced. */
const API_POLICY = "default-src 'none'; frame-ancestors 'none'";
const PERMISSIONS = 'camera=(), geolocation=(), microphone=(), payment=(), usb=(), bluetooth=(), serial=(), hid=(), midi=(), display-capture=(), accelerometer=(), gyroscope=(), magnetometer=()';

/** Response security headers on every API answer, errors and 404s included. No HSTS: the front proxy owns it and local http dev must not get it. */
export function securityHeadersMiddleware(enforce: boolean) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', PERMISSIONS);
    if (enforce) res.setHeader('Content-Security-Policy', API_POLICY);
    else {
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
      res.setHeader('Content-Security-Policy-Report-Only', API_POLICY);
    }
    next();
  };
}
