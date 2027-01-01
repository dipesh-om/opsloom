// DOM assertions for Stress story `play` functions (run in a real browser by test-storybook). Layout facts only: cheap and non-flaky.
import { expect } from "storybook/test";

/** The element must not scroll sideways: nothing inside pushed it wider than its own box. */
export function expectNoHorizontalOverflow(el: Element): void {
  expect(el.scrollWidth, `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}`).toBeLessThanOrEqual(el.clientWidth + 1);
}

/** No element may extend past the right edge of `box`. */
export function expectInside(box: Element, els: Element[]): void {
  const limit = box.getBoundingClientRect().right + 1;
  for (const e of els) expect(e.getBoundingClientRect().right, `${e.textContent?.slice(0, 20)} overflows its container`).toBeLessThanOrEqual(limit);
}

/** No two rectangles may intersect (1px tolerance for borders). */
export function expectNoOverlap(els: Element[]): void {
  const rects = els.map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i]!, b = rects[j]!;
      const overlap = a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
      expect(overlap, `elements ${i} and ${j} overlap`).toBe(false);
    }
  }
}
