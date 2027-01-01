# WB-DS v2: Opsloom design system

> **Status: v2, adopted 19 Nov 2026 (the shared look: the human chose Graphite as the default and Violet as a per-person alternative); v1 was adopted in UX-DS phase 0, 13 Oct 2026.** Decisions below were made by the human on 12 Oct 2026.
> Source: `DESIGN-SYSTEM-RESEARCH.md` §2 (product-skills research) plus the page-by-page audit (`../ui-audit-1012/UI-IMPROVEMENT-PLANNER.md`).
> It extends `../platform-quality/SAAS-UI-STANDARD.md`; this file wins where they differ.
>
> **Decisions (the human, 12 Oct 2026):**
> 1. **Builder width:** full 3-pane from 1280px; 1024–1279px with palette and inspector as collapsible overlays; below 768px a read-only notice.
> 2. **Density:** automatic only. Touch screens get comfortable (44px targets), mouse users get compact. No user toggle in v1.
> 3. **Storybook plus screenshot comparison:** yes, at 375/1024/1440, with baselines in the repo.
> 5. **Acme look:** kept in the ops app through the workspace theme layer (§1a, UX-T1). Decided 12 Oct. **Reversed 19 Nov** (see the v2 decisions below): the customer workspace moves to the platform look; the theme feature stays.
> 4. **Page audit on every UI PR:** yes, failing on new problems against a baseline. The crawl must include **all settings pages and their dialogs, and the admin console**.
>
> **v2 decisions (the human, 19 Nov 2026):** these reverse three v1 decisions on purpose.
> - **Colour:** the indigo primary becomes a near-black primary on neutral greys (**Graphite**, the default); violet is a per-person alternative (**Violet**, §1c).
> - **Typeface:** Geist becomes **Plus Jakarta Sans** for text; Geist Mono stays for IDs, keys and code.
> - **The customer workspace look:** "Acme look kept in the ops app" (decision 5) is retired; that workspace moves to the platform look.
> - **D11, colour choice:** each person may switch between Graphite and Violet from the sidebar footer; Graphite is the default.

**Approach:** keep the shadcn/ui and Radix primitives already in `packages/ui`. This spec borrows:
- control sizes and token tiers from **GitHub Primer**;
- table, toolbar and batch rules from **IBM Carbon**;
- form layout and validation from **Atlassian**;
- record-page anatomy and density modes from **Salesforce Lightning**.

Every rule below is enforced by a shared component or a lint rule, not by memory.

## 1. Tokens

**Source of truth:** `packages/ui/src/styles/globals.css` (Tailwind v4 `@theme` plus `:root` / `.dark`). It is not duplicated in any app's CSS. A `tokens.test.ts` in `packages/ui` parses it and asserts the WCAG contrast pairs, so a token cannot regress silently. Do not adopt Style Dictionary yet. There is no second consumer (Figma/native) to justify a build step. Revisit if a Figma token sync is wanted.

**Colour roles:** Graphite by default (near-black primary, neutral greys), Violet as the alternative (violet primary, violet-tinted neutrals); both value sets are in `globals.css` (`:root` / `.dark` for Graphite, `[data-palette="violet"]` / `.dark[data-palette="violet"]` for Violet). The roles are `background, card, popover, muted, foreground, muted-foreground, border, input, primary, destructive, ring`, `sidebar-active` with `sidebar-active-foreground` (the selected sidebar row: a tint, not a raised chip) and the `success | warning | info | accent-2 | danger` set with `-foreground` (text) and `-subtle` (pill/banner fill).
- **Category colours:** four (`--category-1` violet, `-2` amber, `-3` green, `-4` pink) with one `--category-foreground`, for telling kinds of thing apart (workflow node types, modules). Always shown with an icon and a text label; a fifth kind reuses a colour with a different icon, it does not get a generated colour.
- **Choice colours:** the six builder colours map to status tones (`choiceTone`, `packages/core/src/table-grid/choice-tone.ts`), so a choice, state or count pill in one of them follows the theme; any other colour keeps today's solid pill. A module with no colour takes a category colour by position.
- **Status:** a status is always text plus a dot or icon (`StatusBadge` `dot={false}` is not allowed without an icon). Values are unchanged from v1.
- **Add one token:** `--surface-inset` to replace the five tints in use (`bg-muted/20 /30 /40 /50 /70`, 66 uses).
- **Rules:** no palette classes or hex outside `globals.css` and `charts.tsx`. Status is text + colour + dot or icon, never colour alone. `-foreground` is for text; the plain role is for fills and icons.

**Type scale** (Plus Jakarta Sans for text, loaded per app as `--font-app-sans`; Geist Mono for IDs, keys, code; weights 400/500/600 only):

| Token | Size / line | Use |
|---|---|---|
| `text-xs` | 12 / 16 | meta, helper, error, badge, grid header. Floor: nothing below 12px |
| `text-sm` | 13 / 20 | **body, cell, input, button, nav** |
| `text-md` | 14 / 20 | section titles |
| `text-base` | 16 / 24 | page, dialog and sheet titles; inputs on touch |
| `text-xl` | 20 / 28 | dashboard headings only |
| `text-2xl` | 24 / 32 | KPI numbers, `tabular-nums` |

`text-lg` (18px, 7 uses) is off-scale and gets removed. Primary content must not drift to 12px. Today `text-xs` is used 983 times against `text-sm` 417 times, so the rule is: 12px is for secondary text only.

**Spacing:** 4px base. Layout steps are 8, 12, 16, 24 (`gap-2/3/4/6`). Internal icon-text gaps of 2 and 6px are allowed.

**Radius:** `--radius` is 10px: 6px (`rounded-sm`: chips, checkbox, kbd), 8px (`rounded-md`: controls), 10px (`rounded-lg`: panels, dialogs, popovers), `full` (pills, avatars). Bare `rounded` and `rounded-xl` are banned.

**Elevation and z-index:**
- Panels are flat and border-only. Controls use `shadow-xs`. Popovers use `shadow-md`. Dialogs and sheets use `shadow-lg`.
- Named z layers: sticky 10, grid header 20, overlays 50, toast 60. No arbitrary `z-[…]` (none exist today).
- **Sticky offset:** the page header's height is `--sticky-offset` (3rem), used as `h-sticky` by `PageHeader`. Anything that must stick *below* the header in the same scroll region uses `top-sticky`, never a literal `top-12`. Sticky table headers inside a `Table` or grid stick to their own overflow container, so they use `top-0`.

**Density modes.** Define variables once and expose them as Tailwind utilities (`--spacing-control` yields `h-control`):

| Variable | Compact (default, pointer: fine) | Comfortable (default under `pointer: coarse`, user toggle) |
|---|---|---|
| `--control-h` (input, select, button default) | 32 | 40 (min target 44 via `pointer-coarse`) |
| `--control-h-sm` (toolbar, header secondary) | 28 | 36 |
| `--row-h` grid / list table | 32 / 36 | 44 / 44 |
| `--cell-px` | 8 | 12 |
| `--page-pad` | 12 (<768), 16 | 16, 24 |

Applied as `[data-density="comfortable"]` on `<html>` plus `@media (pointer: coarse)`. `Button` already has `pointer-coarse:min-h-11`; this generalises that rule.

**Panel widths as tokens:** sidebar 232 (icon rail 48), record rail 380, inspector 360, sheet-md 480, sheet-lg 640. These replace the hard-coded `w-[360px]`, `w-[380px]`, `w-[400px]` and `w-[420px]` panels.


## 1a. Workspace theme layer (feature kept; the Acme look is retired on 19 Nov)

The migration spec (`spec/10-screens.md`, decided 5 Oct) kept **the Acme look in phase 1, so ops need no retraining**. That look is retired (19 Nov); its values are listed only as the "Acme value" column below, which is retired too:
- font DM Sans;
- primary #4318FF;
- text #4B465C;
- background #F4F7FE;
- gradient #868CFF→#4318FF.

The platform default is Graphite with Plus Jakarta Sans (or Violet, a person's choice). A **workspace theme** overrides a small, safe set of tokens in the ops app (not only on the login page):

| Themeable token | Acme value (retired) | Guard |
|---|---|---|
| `--primary` / `--primary-foreground` | #4318FF / #FFFFFF | contrast ≥4.5:1 (already enforced for `primaryColor` by CE-A2) |
| `--foreground` | #4B465C | ≥4.5:1 on background and card |
| `--background` (page) | #F4F7FE | cards stay white; borders recomputed |
| `--font-sans` | DM Sans | allow-list: Geist, DM Sans, Inter; no font set means Plus Jakarta Sans (self-hosted, no runtime fetch) |
| `--brand-gradient` | #868CFF→#4318FF | **decoration only**: white text never sits on the light end (2.91:1 fails); text goes on solid #4318FF |

**Not themeable:**
- status colours (success, warning, danger, info);
- radius, spacing, density;
- type scale;
- muted text, which must stay ≥4.5:1. Today's #9C98C4 placeholder fails at 2.73; use #6E6A8E or darker.

Today, CE-A2 branding (name, logo, primaryColor, host, portal tiles) applies **to the login page only**. Extending it to these tokens app-wide is a new item (UX-T1).

## 1c. Colour choice (Graphite or Violet)

Graphite is the default and has no attribute on `<html>`. Violet is a per-person alternative: `data-palette="violet"` on `<html>`, kept in `localStorage` under `wb-palette` (per browser and app, like dark mode, never sent to the server), set before first paint by `InitScripts` (one script with the dark-mode class) and switched by the item under "Dark mode" in the sidebar footer. Violet overrides only the tinted tokens (backgrounds, text, borders, primary, ring, sidebar set); status, category and chart colours, fonts, radius and density are the same in both. A workspace theme applies on top of either. An unknown stored value means Graphite. Every new screen is checked in all four combinations (two colours, light and dark); `tokens.test.ts` runs every contrast pair in all four.

## 1b. Acme screen rules that every ops screen must meet (from spec/10 and spec/17)
- **Lists:** count-pill strip that filters (CE-O5); column chooser; filters; CSV export; a sticky bulk bar on selection; no horizontal page scroll (tables scroll inside their container, or become cards on phones).
- **Detail pages:** two-column **collapsible cards with the same card names as today** (Requests, Payments, Onboarding, Verification, Status, Driver details, Remarks, Allocations, Trip activity).
- **Every reference is a real link:** `<a href>`, opens in a new tab, copyable. That includes the **row → record** link in grids, not just a click handler.
- **Buttons appear only when the server would allow the action** (available-transitions).
- **Forms:**
  - a visible label above every input, never a placeholder used as the label;
  - `inputmode` tel/numeric for phone, OTP, odometer and amounts;
  - an inline error under the field **plus a focusable error summary** on a failed submit;
  - loading → success/error on every submit;
  - secondary fields go in a section set to start collapsed; a collapsed section opens for a required empty field or an error.
- **Taking an action** is one dialog and one press; the full checklist is the on-request preview ("What will this do?"). Money and destructive actions keep the stricter rule below.
- **Money and destructive actions:** confirm with the effect (amount, driver, buckets), a required reason, and a reversal instead of a delete.
- **Field forms (phone first):**
  - 44px targets;
  - the camera opens directly;
  - large photo tiles with retake;
  - an **offline upload queue** with visible state.
- **Live counts** are announced as text (`role=status`, e.g. "12 pending approvals").
- **Loading:** skeletons that keep the layout; no layout shift.
- **Icons:** Lucide only; no emoji.

## 2. Layout grid and breakpoints

- **Tiers:** phone <768, tablet 768-1023, desktop >=1024. The sidebar becomes a sheet and a bottom bar appears below 768 (already true).
- **`sm:` (640) is not a layout breakpoint.** It is used 113 times, more than `md:` (62) and `lg:` (34). It splits the phone range into two layouts, so the 640-767 band is under-tested. Allow `sm:` for padding and type only.
- **Container queries for panels.** Inspectors, sheets and the record rail change width independently of the viewport, so a viewport breakpoint cannot protect them. Zero `@container` uses today; use `@container` / `@md:` on `PageBody`, `Sheet` and `FormGrid`.
- **One scroll region per page.** The shell is `flex min-h-0 flex-1 flex-col` with only the body scrolling. Header 48px and toolbar are sticky.
- **Form grid:** one `FormGrid` component owns `repeat(auto-fill, minmax(15rem, 1fr))`. Fields never use `w-[…]`.

## 3. Page templates (shared components, not copy-pasted classes)

| Template | Anatomy | Notes |
|---|---|---|
| **List** | `PageHeader` (crumb, h1, status, actions: secondary then **one primary rightmost**) > `Toolbar` (40px, search 224, filter/sort/group, count on the right) > bulk bar replaces toolbar on selection > grid/table with sticky header | Phone: toolbar becomes search + Filter + `...`; rows become a **card list** (ops S30). Count is mandatory |
| **Record** | Sticky record header (ID mono, title 16/24, status, actions, `...`) + meta line > main (grouped collapsible sections, label above value) + 380px rail (activity/comments/files) | <1024: one row of five tabs `Details / Activity / Comments / Notes / Attachments` (Notes was added after the four-tab rule was written, and nothing may be lost); assignees at the top of Details; the main action and `...` in a bottom action bar above the phone navigation bar. Hide relations with 0 rows. With no `recordLayout`: an open Details card and a closed Record info card, whose open state is remembered per person |
| **Home** | `PageHeader` (crumb "Home", h1, actions: From template, **New workflow** rightmost) > summary tiles (links, `text-2xl tabular-nums` number in `role=status`) > Needs attention > Start from a template > First steps > Recent changes | Each block is a labelled `<section>` with an `h2`, its own skeleton and `ErrorState` with Retry; a block is **left out** (not shown empty) when the person may not read its data. Counts are capped ("50+"). First steps never returns once completed |
| **Settings** | The page body is a `max-w-2xl` single column, 14px section titles, sticky save bar when long. **From 1024: a 200px side menu** beside it, the pages in three groups (Workspace; People; Access and security), the current page marked `aria-current`. Below 1024 the menu is the scrolling row of tabs; only one of the two is displayed | Right-aligned `[Cancel][Save]` |
| **Designer / canvas** | Palette 224 / canvas flex / inspector 360, each its own scroll; React Flow node text >=12px | <768: read-only notice or an inspector drawer, never a squeezed 3-pane. Used by the workflow designer and the form designer (Design tab): both side panes are overlays below 1280, closed until opened |
| **Dialog / sheet** | Dialog `size`: sm 384 (confirm), md 512 (form, default), lg 672 (editor), xl 896 (preview); wrap long content in `DialogBody` to keep header and footer fixed. Sheet: md 480, lg 640 | Header and footer fixed, **body scrolls**, `max-h: calc(100dvh - 2rem)`, footer right-aligned `[Cancel][Primary]`. <768: full-width bottom sheet |


**Builder lists (`BuilderList`).** Workflows, Forms, Functions, Rules and Reports share one layout, `apps/builder/src/components/shell/builder-list.tsx`: `PageHeader` > `Toolbar` (`aria-label="List toolbar"`: search, filters, count) > rows or an `EmptyState`. The count is a `role="status"` span (`12 workflows`, or `3 of 12 workflows` while a search or filter narrows it; the total is taken after the "Show archived" scope). Filters are toolbar items: priority 1 never collapses, priority 2 or 3 fold into "More". Workflows has a Status filter (Any, Published, Draft, Not published) drawn with `StatusBadge`. The rules (filtering, status, count wording) are pure functions in `list-model.ts`, so they are unit-tested without a browser. A page needing its own layout does not skip this: it adds a toolbar item.

**Module icon and colour.** A module may carry an icon (a name from `NAV_ICON_NAMES`) and a colour (`var(--category-1..4)` only). Both are optional; with neither, the module shows the default icon in the default colour. The picker lives in the "Edit module" dialog; a value the picker does not offer (set by another route) shows as "Current: custom" and selects no radio.

**Grouped list (a List template variant).** A list grouped by a column draws its column header **once**, as a sticky strip above the groups; each group is a collapsible row plus a body that keeps a screen-reader-only header, so cells are still announced with their column. The strip sorts, resizes, pins and hides columns for every group, its tick box selects the rows of every open group, and the strip and the groups scroll sideways together. Alt+ArrowDown / Shift+F10 on a cell in a group opens that column's menu on the strip. Built with `DataGrid`'s `header="screen-reader"`, `scrollLeft`, `selectAll`, `onHeaderMenuRequest` and `headerMenuRequest` props (all off by default); the strip and the groups keep the same inner width on classic (always-visible) scrollbars by sums of numbers known before layout, never by reading a grid's own size back: the classic bar's size is read once from a probe (0 on overlay scrollbars); a group scrolls up and down when it has a next page or its rows are taller than the cap (`groupScrolls`) and then draws the bar itself, while the strip and every other group leave that width free on the right; every group box adds that size below for the sideways bar, so no row is hidden and no bar appears or vanishes by itself. The cost is a constant blank band on classic bars on the strip and the groups that do not scroll. Phones show cards, not this.


**Workflow canvas (a Designer / canvas variant).** A state node has a header strip: an icon and the kind in words (Start, Step, Done, Failed), tinted by the tone of the state's colour; the tone comes from `choiceTone` and a state with no colour reads the shared `suggestedStateColor` for its kind (one source, no second table). A colour outside the six tones gives a neutral header and a dot in that colour. Nodes are at least 168px wide and nothing on the canvas is under 12px. The left pane is the **state palette** (four kinds; click adds at the next free spot, drag adds at the drop point; read-only versions show the notice, no items). The header keeps Test, Publish and the draft action at every width, and Validate down to 600px; the other nine actions are always under More. **Fit.** The first fit waits until every node is measured and the pane has a width, then fits to the Start state when the whole graph cannot fit at the readable floor (zoom 0.65); a page that re-renders while loading must not cancel it. The **Fit button** is deliberately not bound by that floor: it shows everything, so on a wide graph at 820 it may go lower (0.54 DP lifecycle, 0.48 Work order), and that is intended.

**Acme page templates (added from spec/10). Each is built once as a shared template:**

| Template | Used by (old screen → new) | Anatomy |
|---|---|---|
| **Approval queue** | waiver, penalty, SD discount, scheme change, car drop and change, cash and cheque requests | List template plus count pills by state, a bulk Approve/Reject bar with a shared **required reason**, four-eyes hint, row → record link |
| **Statement / ledger** | Driver Hisab, Payments card, tally ledger | Bucket strip (hub fee · SD · EMI interest · settlement) at the top; weekly rows; header totals computed from the same lines (no rounding mismatch); amount → break-up drawer |
| **Run / batch review** | Settlement run | Stepper (data-ready checks → calculate → review lines → bulk approve or hold → payout), each step with a status; lines grid with exceptions first |
| **Pivot report** | Vehicle Report | Metrics × date × hub pivot; a cell drills down to rows **for that day**; CSV |
| **Field form (phone)** | handover, receive, recovery | One column; sticky bottom action; photo checklist; odometer with OCR suggestion; GPS capture; offline queue |
| **Paged slab grid** | settlement TPW (1,164 rows) | Paged grid plus CSV template and upload with dry run (CE-M6) |

## 4. Component rules that prevent the reported breakages

1. **Flex/grid children that hold text carry `min-w-0`.** A flex item's default `min-width: auto` is the usual cause of overlapping text, because one unbreakable value pushes its siblings. `Field` and `PageHeader` already do this. Bake it into every shared row primitive (list item, toolbar group, card header, key-value, menu item).
2. **Two text modes only.**
   - *Single-line:* labels, titles, headers, cells, crumbs, nav, chips. Use `truncate` through one `TruncatedText` that shows a Tooltip only when `scrollWidth > clientWidth`, on hover and keyboard focus. This replaces the 122 `title=` attributes.
   - *Wrapping:* descriptions, help, errors, comments, user content. Use `overflow-wrap:anywhere`, with `line-clamp-2/3` in cards.
   - `break-all` is for mono IDs, URLs and keys only. Never use it on prose.
3. **No fixed `w-` on text containers.** Use `min-w` + `max-w` + `flex-1`, or a panel-width token. Fixed sizes are only for icons, avatars, checkboxes and the tokens in section 2.1. Use `dvh`, not `vh` (5 `max-h-[90vh]`).
4. **Buttons:** `whitespace-nowrap`, the label is a `truncate` span (`max-w-48` in toolbars), and the icon is `shrink-0`. One primary per view. All icon-only buttons are `IconButton`.
5. **Table header (grid and simple table):**
   - one line, `whitespace-nowrap`, the label in a single `truncate` span, with a Tooltip on truncation;
   - height equals the row height (32 grid / 36 list); the sort icon and resize handle are reserved space (24px right padding when sortable), so the label can never run under them;
   - numeric columns right-align header and cell;
   - sticky `top-0 z-20`, optional sticky first column;
   - resizable with a persisted layout; min width 72 (grid constant is 60 today), max 480; defaults by type: id 120, text 200, number 112, date 144, status 128, bool 80;
   - never wrap a header, and never put controls other than sort/resize inside it.
6. **Table cells:** one line with `truncate` is the default. Wrapping is an explicit column option with `auto` row height. Status pills use `shrink-0` and never truncate. Simple `Table` becomes `table-fixed` with a width prop per column, and its container is a horizontal scroller with `min-w-full`.
7. **Toolbar overflow.** A single `Toolbar` component takes items with `priority` (1 always visible; 2 collapses when the toolbar is under 720px wide, 3 under 520px, which is roughly the 1024 and 768 window tiers once a sidebar is beside it), measured on the toolbar itself with a `ResizeObserver`. A higher number means it collapses sooner. Priority 1 items never collapse and keep their size (the group never scrolls sideways; the search gives way). Collapsed items move into one `... More` DropdownMenu. Search is never collapsed, only narrowed (min 112). Count is never collapsed: when the search at 112, the controls and the count do not fit one line (grouped by a long column name with a sort active, a search and a filter chip, 768 to 820 wide), the line wraps (the count or the search on a row of its own, right-aligned count) and the bar grows to its content, so nothing is clipped, covered or laid over the row below; a bar that fits stays 40px, identical to before. `PageHeader` actions follow the same rule instead of `overflow-x-auto` scrolling: pass `actionItems` (the Toolbar's item type, measured on the header) rather than `actions`; the free-form `actions` prop keeps the scroll fallback.
8. **Long translations and values.** Budget +40% on every label. No label sits beside a control on one line unless it survives 140% length (so `Field` stays label-above). Titles use `text-wrap: balance`. Stories must include a pseudo-locale (accented, 140%) and an 80-character unbroken string.
9. **Inputs on touch:** 16px text and >=44px target through the density variables. A native `<select>` is allowed only with `nativeSelectClass`, which should become a `NativeSelect` component.
10. **Radii, shadows, heights come from tokens.** A component never invents `h-9`, `rounded`, `shadow-[…]`.


## 5. Checklist for every UI PR
- Uses only WB-DS tokens and components: no new arbitrary `text-[…]`, `w-[…]`, palette colours, `z-[…]` or `shadow-[…]`.
- Checked at 375 / 1024 / 1440, with a long value (80 characters, unbroken), a 140% label, and the empty, loading and error states.
- One primary action per view; icon-only buttons use `IconButton` with a label.
- Touch targets ≥44px under coarse pointers; axe clean.
- A story added or updated, including the stress story (how to run it: `packages/ui/STORYBOOK.md`).

## 6. Pages that must pass once this lands (from the 12 Oct audit)
- Form designer
- API connector page
- Workflow canvas (labels, minimap, fit)
- Settings › Roles
- Table › Access tab
- Functions, Audit log, Members and Events tables
- Ops table toolbar at 1024
- Transition inspector tabs

See `UI-IMPROVEMENT-PLANNER.md` for the details and screenshots.
