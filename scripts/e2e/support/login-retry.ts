const onLogin = (url: string): boolean => /\/login(\?|$)/.test(url);

/**
 * True when the page has already left /login: the login page sends a signed-in visitor away (redirectIfSignedIn), so a retry whose first try
 * did create the session lands elsewhere after goto('/login') and has no form to fill. The sign-in is then done, not hung on a missing field.
 */
export function alreadySignedIn(page: { url(): string }): boolean {
  return !onLogin(page.url());
}

/**
 * Runs a sign-in; if it fails with the page still on /login (the credential request went out and the app stayed there: a cold or
 * loaded dev server), runs it once more. Any other failure is not a login problem and is rethrown as it is; a second failure is final.
 */
export async function retryOnLogin(page: { url(): string }, attempt: () => Promise<void>, onRetry: () => void = () => undefined): Promise<void> {
  try {
    await attempt();
  } catch (e) {
    if (!onLogin(page.url())) throw e;
    console.log('[e2e] still on /login after the sign-in; signing in once more');
    onRetry();
    await attempt();
  }
}
