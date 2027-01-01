import fs from 'node:fs';
import path from 'node:path';
import type { LoadContext, Plugin } from '@docusaurus/types';

// Standalone HTML pages that live beside the Markdown under docs/ (the architecture atlas, the concept diagrams, the test
// catalogue index) are linked from the Markdown. This plugin serves them as they are, at the same path under /docs/:
// a placeholder route per file keeps the broken-link check honest, and postBuild copies the real file over the placeholder.
const SECTIONS = ['concepts', 'getting-started', 'guides', 'operations', 'testing', 'architecture'];
const SKIP = new Set(['internal', 'archive', 'node_modules']);

function htmlFiles(root: string, rel = ''): string[] {
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : htmlFiles(root, path.posix.join(rel, e.name));
    return e.name.endsWith('.html') ? [path.posix.join(rel, e.name)] : [];
  });
}

export default function staticDocsPlugin(context: LoadContext): Plugin<string[]> {
  const docsRoot = path.resolve(context.siteDir, '../../docs');
  return {
    name: 'wb-static-docs',
    async loadContent() {
      return SECTIONS.flatMap((s) => htmlFiles(docsRoot, s));
    },
    async contentLoaded({ content, actions }) {
      const component = '@site/src/components/StaticPage.tsx';
      for (const rel of content) {
        actions.addRoute({ path: `/docs/${rel}`, component, exact: true });
        if (rel.endsWith('/index.html')) actions.addRoute({ path: `/docs/${rel.slice(0, -'index.html'.length)}`, component, exact: true });
      }
    },
    async postBuild({ outDir, content }) {
      for (const rel of content) {
        const to = path.join(outDir, 'docs', rel);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(docsRoot, rel), to);
      }
    },
  };
}
