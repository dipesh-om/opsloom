// Markdown helpers: fence stripping, inline-code stripping, link extraction, GitHub heading slugs.

// Blank out fenced code blocks (``` or ~~~), keeping line numbers.
export function stripFences(md) {
  let fence = null;
  return md
    .split('\n')
    .map((line) => {
      const m = line.match(/^\s*(`{3,}|~{3,})/);
      if (m && (fence === null || m[1].startsWith(fence))) {
        fence = fence === null ? m[1] : null;
        return '';
      }
      return fence === null ? line : '';
    })
    .join('\n');
}

export function stripInlineCode(text) {
  return text.replace(/(`+)[^\n]*?\1/g, (s) => ' '.repeat(s.length));
}

const LINK = /!?\[(?:[^\]\\\n]|\\.)*\]\(\s*(<[^>\n]*>|[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)/g;

const NESTED = /\[(?:!\[[^\]\n]*\]\([^)\n]*\)|[^\]\\\n]|\\.)*\]\(\s*(<[^>\n]*>|[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)/g;

// Link and image targets outside fences and inline code: [{ target, line }].
export function linkTargets(md) {
  const out = [];
  stripInlineCode(stripFences(md))
    .split('\n')
    .forEach((line, i) => {
      const seen = new Set();
      for (const re of [LINK, NESTED]) {
        for (const m of line.matchAll(re)) {
          const target = m[1].replace(/^<|>$/g, '');
          if (target && !seen.has(target)) {
            seen.add(target);
            out.push({ target, line: i + 1 });
          }
        }
      }
    });
  return out;
}

function plainHeading(text) {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[`*_~]/g, (c) => (c === '_' ? '_' : ''))
    .trim();
}

export function slugify(text) {
  return plainHeading(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, '')
    .replace(/ /g, '-');
}

// The set of anchors GitHub generates for a markdown file (duplicates get -1, -2, ...).
export function headingSlugs(md) {
  const counts = new Map();
  const slugs = new Set();
  for (const m of stripFences(md).matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = slugify(m[1]);
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  for (const m of md.matchAll(/<a\s+[^>]*(?:name|id)="([^"]+)"/g)) slugs.add(m[1]);
  return slugs;
}
