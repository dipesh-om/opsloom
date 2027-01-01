import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';
import staticDocs from './plugins/static-docs';

// The site reads docs/ in place and apps/docs/generated/ when it exists (git-ignored, written by the generators in later tasks).
// Nothing here may reach the network at build or run time: no external fonts, scripts or analytics (checked by
// scripts/docs/offline-check.mjs). Mermaid (theme-mermaid) and search (docusaurus-search-local) are bundled.
const siteDir = __dirname;
const generatedDir = path.join(siteDir, 'generated');
const hasGenerated = fs.existsSync(generatedDir) && fs.readdirSync(generatedDir, { recursive: true }).some((f) => /\.mdx?$/.test(String(f)));

const config: Config = {
  title: 'Opsloom',
  tagline: 'Workflows and an ops panel on Postgres',
  // Served from the root of whatever hosts it (GitHub Pages sets baseUrl at deploy time through DOCS_BASE_URL).
  url: process.env.DOCS_SITE_URL ?? 'http://localhost',
  baseUrl: process.env.DOCS_BASE_URL ?? '/',
  favicon: 'img/favicon.svg',
  onBrokenLinks: 'throw',
  onBrokenAnchors: 'warn',
  // Plain .md files under docs/ are CommonMark, not MDX: braces and angle brackets in prose must not break the build.
  markdown: {
    format: 'detect',
    mermaid: true,
    hooks: { onBrokenMarkdownLinks: 'warn', onBrokenMarkdownImages: 'warn' },
  },
  themes: [
    '@docusaurus/theme-mermaid',
    [
      '@easyops-cn/docusaurus-search-local',
      {
        hashed: true,
        indexDocs: true,
        indexPages: true,
        indexBlog: false,
        docsRouteBasePath: hasGenerated ? ['docs', 'generated'] : ['docs'],
        docsDir: hasGenerated ? ['../../docs', 'generated'] : ['../../docs'],
        language: ['en'],
        explicitSearchResultPath: true,
      },
    ],
  ],
  presets: [
    [
      'classic',
      {
        docs: {
          id: 'default',
          path: '../../docs',
          routeBasePath: 'docs',
          sidebarPath: './sidebars.ts',
          include: [
            'concepts/**/*.{md,mdx}',
            'getting-started/**/*.{md,mdx}',
            'guides/**/*.{md,mdx}',
            'operations/**/*.{md,mdx}',
            'testing/**/*.{md,mdx}',
            'reference/*.{md,mdx}',
            'reference/features/**/*.{md,mdx}',
            'architecture/**/*.{md,mdx}',
          ],
          // reference/README.md links to the docs index and the API folder, and reference/file-formats.md to packages/config-format:
          // paths outside what the site serves, so they would fail the broken-link check. They return when those targets are served.
          exclude: ['**/internal/**', '**/archive/**', '**/_*.{md,mdx}', 'reference/README.md', 'reference/file-formats.md'],
        },
        blog: false,
        theme: { customCss: './src/css/custom.css' },
      } satisfies Preset.Options,
    ],
  ],
  plugins: [
    staticDocs,
    ...(hasGenerated
    ? [
        [
          '@docusaurus/plugin-content-docs',
          { id: 'generated', path: 'generated', routeBasePath: 'generated', sidebarPath: './sidebars.generated.ts' },
        ],
      ]
    : []),
  ],
  themeConfig: {
    colorMode: { respectPrefersColorScheme: true },
    navbar: {
      title: 'Opsloom',
      items: [
        { type: 'docSidebar', sidebarId: 'docs', position: 'left', label: 'Docs' },
        ...(hasGenerated ? [{ type: 'docSidebar' as const, docsPluginId: 'generated', sidebarId: 'generated', position: 'left' as const, label: 'Reference' }] : []),
      ],
    },
    footer: { style: 'dark', copyright: 'Opsloom documentation. Built offline from the repository.' },
    mermaid: { theme: { light: 'neutral', dark: 'dark' } },
  } satisfies Preset.ThemeConfig,
};

export default config;
