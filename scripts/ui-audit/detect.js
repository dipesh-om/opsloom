// Page-audit layout detector. Ported unchanged (semantics) from the ui-audit crawler (worktree ui-audit, .claude/ui-audit/detect.js).
// Runs inside the page via page.evaluate(<this file's text>); pure DOM, no network. Returns:
//   pageOverflowX (px), clipped[], truncated (count; ellipsis is intentional, never a finding), overlaps[], headerCollisions[],
//   offscreen[], smallTargets (count), smallTargetEls[] (their labels and sizes, for the log; never part of a baseline key), offScaleFont {px: count}, tinyFont (count), plus title/h1/height for context.
// Labels are `tag#id[role] "first 60 chars of text"`; scripts/ui-audit/compare.mjs turns them into stable baseline keys.
(() => {
  const vw = window.innerWidth, out = { pageOverflowX: 0, clipped: [], truncated: 0, overlaps: [], headerCollisions: [], offscreen: [], smallTargets: 0, smallTargetEls: [], offScaleFont: {}, tinyFont: 0 };
  const de = document.documentElement;
  out.pageOverflowX = Math.max(0, de.scrollWidth - vw);
  const visible = (el, r) => { if (!r.width || !r.height) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05; };
  const label = (el) => { const t = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60); const tag = el.tagName.toLowerCase(); const id = el.id ? '#' + el.id : ''; const role = el.getAttribute('role'); return `${tag}${id}${role ? '[' + role + ']' : ''} "${t}"`; };
  // a small target's name for the log: its text, else (an icon-only control) its aria-label, what its aria-labelledby points at, or its title; only smallTargetEls uses it, so no baseline key moves
  const nameOf = (el) => { const l = label(el); if (/ ""$/.test(l)) { const by = (el.getAttribute('aria-labelledby') || '').split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' '); const n = (el.getAttribute('aria-label') || by.trim() || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 60); if (n) return l.slice(0, -2) + '"' + n + '"'; } return l; };
  // reachable by scrolling: a scrolling ancestor (overflow auto/scroll) whose own box ends inside the viewport
  const inScroller = (el) => { for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) { if (/auto|scroll/.test(getComputedStyle(a).overflowX) && a.getBoundingClientRect().right <= vw + 2) return true; } return false; };
  // wholly outside the box of a clipping ancestor (overflow auto/scroll/hidden/clip) that does NOT also hold `other`: scrolled out of view, so it cannot be on screen with `other`.
  // An absolute/fixed box is clipped only by ancestors from its containing block inwards: a static ancestor on the way up does not clip it (a fixed box: only a transformed one).
  const scrolledOut = (el, r, other) => {
    const pos = (n) => getComputedStyle(n).position, moved = (n) => getComputedStyle(n).transform !== 'none';
    let abs = pos(el) === 'absolute', fix = pos(el) === 'fixed';
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      let clips = getComputedStyle(a).display !== 'contents'; // a display:contents ancestor has no box, so it clips nothing
      if (fix) { if (moved(a)) fix = false; else clips = false; }
      else if (abs) { if (pos(a) !== 'static' || moved(a)) abs = false; else clips = false; }
      if (clips && !a.contains(other) && /auto|scroll|hidden|clip/.test(getComputedStyle(a).overflowY)) { const c = a.getBoundingClientRect(); if (r.bottom <= c.top || r.top >= c.bottom) return true; }
      if (pos(a) === 'absolute') abs = true; else if (pos(a) === 'fixed') fix = true;
    }
    return false;
  };
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
  const all = [...document.body.querySelectorAll('*')].filter((el) => !el.closest('svg,canvas,[aria-hidden="true"],script,style,noscript'));
  const leaves = [];
  const scale = new Set([12, 13, 14, 16, 20, 24, 30, 36]);
  for (const el of all) {
    const r = el.getBoundingClientRect();
    if (!visible(el, r)) continue;
    if (ownText(el)) {
      const s = getComputedStyle(el);
      const srOnly = r.width <= 1 && r.height <= 1 && /hidden|clip/.test(s.overflow); // visually hidden on purpose (Tailwind sr-only): never a clipped finding
      const fs = Math.round(parseFloat(s.fontSize));
      if (fs < 12) out.tinyFont++;
      else if (!scale.has(fs)) out.offScaleFont[fs] = (out.offScaleFont[fs] || 0) + 1;
      // clipped vs truncated
      if (!srOnly && el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0 && /hidden|clip/.test(s.overflowX + s.overflow)) {
        if (s.textOverflow === 'ellipsis') out.truncated++; else if (out.clipped.length < 40) out.clipped.push({ el: label(el), w: el.clientWidth, need: el.scrollWidth });
      }
      // text spilling out of a fixed box without overflow handling
      let p = el.parentElement;
      while (p && getComputedStyle(p).display === 'contents') p = p.parentElement; // a display:contents wrapper has no box of its own
      if (p && !srOnly && s.whiteSpace.includes('nowrap')) {
        const pr = p.getBoundingClientRect(), ps = getComputedStyle(p);
        if (r.right > pr.right + 3 && !/hidden|clip|auto|scroll/.test(ps.overflowX) && out.clipped.length < 40) out.clipped.push({ el: label(el), spill: Math.round(r.right - pr.right), kind: 'spills-parent' });
      }
      leaves.push({ el, r });
    }
    if (r.right > vw + 2 && r.left < vw && !inScroller(el) && el.matches('button,a,input,select,textarea,[role=button],[role=tab],th,[role=columnheader]') && out.offscreen.length < 30) out.offscreen.push(label(el));
    if (el.matches('button,a[href],input,select,[role=button],[role=tab],[role=checkbox],[role=menuitem]') && (r.width < 24 || r.height < 24) && r.width > 0 && !(r.width <= 1 && r.height <= 1 && /hidden|clip/.test(getComputedStyle(el).overflow))) { out.smallTargets++; if (out.smallTargetEls.length < 30) out.smallTargetEls.push(`${nameOf(el)} ${Math.round(r.width)}x${Math.round(r.height)}`); } // a sr-only skip link is shown on focus, never a pointer target
  }
  // header collisions
  for (const th of document.querySelectorAll('th:not([scope=row]):not([scope=rowgroup]),[role=columnheader]')) { // a row header is content; only column headers can collide
    const r = th.getBoundingClientRect(); if (!visible(th, r)) continue;
    const s = getComputedStyle(th); const lh = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.4;
    const inner = th.querySelector('span,div,button') || th;
    // wrapped = one run of the cell's own text breaks over several lines (stacked short lines, name over key, are fine)
    const wraps = th.innerText.trim() && (() => { const w = document.createTreeWalker(th, NodeFilter.SHOW_TEXT); for (let n = w.nextNode(); n; n = w.nextNode()) { if (!n.textContent.trim()) continue; const rg = document.createRange(); rg.selectNodeContents(n); if (new Set([...rg.getClientRects()].map((q) => Math.round(q.top))).size > 1) return true; } return false; })();
    const over = inner.scrollWidth > inner.clientWidth + 2 && getComputedStyle(inner).textOverflow !== 'ellipsis';
    if ((wraps || over) && out.headerCollisions.length < 40) out.headerCollisions.push({ th: label(th), w: Math.round(r.width), h: Math.round(r.height), wraps: !!wraps, overflow: over });
  }
  // overlapping text boxes (grid bucketed)
  const B = 80, grid = new Map();
  leaves.slice(0, 3000).forEach((o, i) => { for (let x = Math.floor(o.r.left / B); x <= Math.floor(o.r.right / B); x++) for (let y = Math.floor(o.r.top / B); y <= Math.floor(o.r.bottom / B); y++) { const k = x + ':' + y; (grid.get(k) || grid.set(k, []).get(k)).push(i); } });
  const seen = new Set();
  for (const ids of grid.values()) for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) {
    const i = ids[a], j = ids[b], key = i < j ? i + '-' + j : j + '-' + i; if (seen.has(key)) continue; seen.add(key);
    const A = leaves[i], C = leaves[j]; if (A.el.contains(C.el) || C.el.contains(A.el)) continue;
    if (scrolledOut(A.el, A.r, C.el) || scrolledOut(C.el, C.r, A.el)) continue; // reachable by scrolling, never on screen at the same time as the other box
    const ix = Math.min(A.r.right, C.r.right) - Math.max(A.r.left, C.r.left), iy = Math.min(A.r.bottom, C.r.bottom) - Math.max(A.r.top, C.r.top);
    if (ix > 3 && iy > 3) {
      // ignore stacked layers (dialogs/popovers over content): different fixed/absolute stacking roots
      const pos = (e) => { for (let n = e; n; n = n.parentElement) { const p = getComputedStyle(n).position; if (p === 'fixed' || p === 'sticky') return n; } return null; };
      if (pos(A.el) !== pos(C.el)) continue;
      if (out.overlaps.length < (window.__AUDIT_OVERLAP_CAP || 40)) out.overlaps.push({ a: label(A.el), b: label(C.el), ix: Math.round(ix), iy: Math.round(iy) });
    }
  }
  out.title = document.title; out.h1 = (document.querySelector('h1')?.innerText || '').trim().slice(0, 80);
  if (out.smallTargets > out.smallTargetEls.length) out.smallTargetEls.push(`+${out.smallTargets - out.smallTargetEls.length} more`);
  out.height = de.scrollHeight;
  return out;
})()
