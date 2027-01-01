import { expect, test, type Page } from '@playwright/test';
import { INIT_SCRIPT } from '../../../packages/ui/src/blocks/init-model.ts';

/**
 * A not-found page of a signed-in app logs no React "script tag" error. In a DEVELOPMENT build Next re-renders the root layout in the browser
 * on a 404 response, and React then logs `Encountered a script tag while rendering React component` for every <script> a component creates
 * (the init script). The message exists only in dev builds, so the check is skipped when the stack serves production builds
 * (E2E_APP_MODE=prod, set by scripts/ui-audit/ci.sh): it would pass there and prove nothing. It still runs on `next dev` (the default).
 */
export async function expectNoScriptTagError(page: Page, path: string, notFoundText: RegExp | string): Promise<void> {
  test.skip(process.env.E2E_APP_MODE === 'prod', 'the "script tag" message exists only in development builds; a production build would pass without checking anything');
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  const res = await page.goto(path);
  expect(res?.status()).toBe(404);
  await expect(page.getByText(notFoundText).first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(errors.filter((e) => /script tag/i.test(e))).toEqual([]);
}

async function darkAndViolet(page: Page): Promise<void> {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    try { localStorage.setItem('wb-palette', 'violet'); } catch { /* blocked */ }
  });
}

/**
 * Dark mode and the Violet choice are applied before first paint on the page the person lands on after signing in: the server HTML (what the
 * browser parses before it paints) carries both inline init scripts, ahead of any page content; and in the live page, with a dark system and
 * Violet chosen, <html> has the dark class and data-palette after a load and after a reload (the client provider must not undo them).
 * The scripts' own behaviour is unit-tested (theme-model.test.ts, palette-model.test.ts).
 */
export async function expectThemeBeforeFirstPaint(page: Page): Promise<void> {
  await darkAndViolet(page);
  const path = new URL(page.url()).pathname;
  const res = await page.context().request.get(path);
  expect(res.ok(), `GET ${path} is a 200`).toBe(true);
  const html = await res.text();
  const bodyAt = html.indexOf('<body');
  expect(bodyAt, 'the server HTML has a <body>').toBeGreaterThan(-1);
  // ONE script carries both, so the parser cannot paint between the dark class and the palette: the server HTML has it exactly once, inside
  // <body>, before any page content, and the only script element between <body> and the end of that script is the script itself.
  const at = html.indexOf(INIT_SCRIPT, bodyAt);
  expect(at, 'the single init script (theme, then palette) is in the server HTML, inside <body>').toBeGreaterThan(-1);
  expect(html.indexOf(INIT_SCRIPT, at + 1), 'the init script is in the server HTML once').toBe(-1);
  expect(html.slice(bodyAt, at), 'the init script comes before any page content').not.toMatch(/<(main|nav|aside|header|form|h1|button)[\s>]/);
  expect(html.slice(bodyAt, at).match(/<script/g)?.length ?? 0, 'one script element holds both: no other script before it opens').toBe(1);
  for (const nav of ['goto', 'reload'] as const) {
    if (nav === 'goto') await page.goto(path); else await page.reload();
    await expect(page.locator('html'), `dark class (${nav})`).toHaveClass(/(^|\s)dark(\s|$)/);
    await expect(page.locator('html'), `Violet palette (${nav})`).toHaveAttribute('data-palette', 'violet');
  }
}

/**
 * A not-found page in a DEVELOPMENT build is rendered by the browser: the server sends Next's bare error shell (`<html id="__next_error__">`,
 * no root layout, so no init scripts; measured, Next 16.3). The saved look there (dark mode, and the Violet palette) comes from the client
 * ThemeProvider, so both must still apply.
 */
export async function expectDarkOnNotFound(page: Page, path: string): Promise<void> {
  await darkAndViolet(page);
  await page.goto(path);
  await expect(page.getByText(/not found|could not be found/i).first()).toBeVisible();
  await expect(page.locator('html'), 'dark class on the not-found page').toHaveClass(/(^|\s)dark(\s|$)/);
  await expect(page.locator('html'), 'Violet palette on the not-found page').toHaveAttribute('data-palette', 'violet');
}

/** The colour the person actually sees behind the page and on its heading: what is painted, not which attribute is on <html>. */
async function paintedColours(page: Page): Promise<{ background: number; text: number }> {
  return page.evaluate(() => {
    // any CSS colour (the computed value can be oklch(), color(srgb ...), rgb()): paint it on a 1x1 canvas and read the pixel back
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const lum = (css: string): number | null => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r8, g8, b8, a8] = ctx.getImageData(0, 0, 1, 1).data;
      if (a8 === 0) return null;
      const [r, g, b] = [r8, g8, b8].map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    let background = 1; // an unpainted canvas is white
    for (let el: Element | null = document.querySelector('h1, h2, p') ?? document.body; el; el = el.parentElement) {
      const l = lum(getComputedStyle(el).backgroundColor);
      if (l !== null) { background = l; break; }
    }
    const heading = document.querySelector('h1, h2, p');
    return { background, text: (heading && lum(getComputedStyle(heading).color)) ?? 0 };
  });
}

/**
 * A saved dark choice wins over a LIGHT operating system on the not-found page too, and it is PAINTED: a dark background and a light heading,
 * not only the class on <html> (the built-in Next 404 paints from the OS scheme alone, white on a light OS, whatever <html> says).
 */
export async function expectSavedDarkOnNotFound(page: Page, path: string): Promise<void> {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.addInitScript(() => {
    try { localStorage.setItem('theme', 'dark'); localStorage.setItem('wb-palette', 'violet'); } catch { /* blocked */ }
  });
  await page.goto(path);
  await expect(page.getByText(/not found|could not be found/i).first()).toBeVisible();
  await expect(page.locator('html'), 'dark class on the not-found page, saved dark and a light OS').toHaveClass(/(^|\s)dark(\s|$)/);
  await expect(page.locator('html'), 'Violet palette on the not-found page').toHaveAttribute('data-palette', 'violet');
  await expect.poll(async () => (await paintedColours(page)).background, { message: 'the page background is painted dark (luminance)' }).toBeLessThan(0.2);
  expect((await paintedColours(page)).text, 'the heading text is painted light (luminance)').toBeGreaterThan(0.5);
}

/** The tab title of a not-found page says so (not the app name alone). */
export async function expectNotFoundTitle(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByText(/not found|could not be found/i).first()).toBeVisible();
  await expect(page, 'the tab title names the not-found page').toHaveTitle(/^Page not found/);
}
