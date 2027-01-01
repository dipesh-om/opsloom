# Fonts

The app fonts are committed here and served by `next/font/local` for the default and mono fonts (builder, ops and admin `src/app/layout.tsx`) and by plain `@font-face` for the three workspace-theme fonts (`packages/ui/src/styles/fonts.css`, imported by the shared `globals.css`). The theme fonts are plain CSS because `next/font/local` names the family after the JS const (`dmSans`), and a themed workspace's computed `font-family` must contain the real name ("DM Sans"). Nothing is fetched from Google at dev, build or run time: the old `next/font/google` lookup failed persistently on some CI runners (`next/font/google queries have exactly one entry`).

Each file is the **latin** subset (the one `next/font/google` served for `subsets: ["latin"]`) of the variable font, as published by Google Fonts. Licence for all of them: SIL Open Font License 1.1; the licence text of each family is in `OFL-<family>.txt` next to the file.

| File | Family | Weight axis | Used by |
| --- | --- | --- | --- |
| `plus-jakarta-sans-latin.woff2` | Plus Jakarta Sans | 200..800 (faces declared 400 600) | builder, ops, admin (`--font-app-sans`) |
| `geist-latin.woff2` | Geist | 100..900 | every app with the shared globals (`--font-geist-sans` = "Geist", loads only when used) |
| `geist-mono-latin.woff2` | Geist Mono | 100..900 | builder, ops, admin (`--font-geist-mono`) |
| `dm-sans-latin.woff2` | DM Sans | 100..1000 | themed workspaces (`--font-dm-sans` = "DM Sans", loads only when used) |
| `inter-latin.woff2` | Inter | 100..900 | themed workspaces (`--font-inter` = "Inter", loads only when used) |

To add or update a font: download the latin woff2 from `https://fonts.googleapis.com/css2?family=<Family>:wght@<range>` (the block commented `/* latin */`), add its OFL text, add a row above. `scripts/ci/local-fonts.test.mjs` checks that no app imports `next/font/google`, that every `localFont` file exists, that `fonts.css` keeps the real family names and is a woff2, and that each family has its licence.
