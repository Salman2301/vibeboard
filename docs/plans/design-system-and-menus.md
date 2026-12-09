# Design system on the board, and right-click menus (Part C)

Status: built (C1–C5). Decisions first, then the API, the UI, the safety model and the steps; what was built and
what is left are at the end. Follows Parts A and B (docs/plans/git-and-code.md): it reads their element-map component tables and
uses the capture-by-screen path.

## Problem

- The board knows each screen's components and sources (Part B) but not the app's **design system**: its tokens
  (colours, type, spacing) and its shared components. When a token file or a shared `Button` changes, the owner
  cannot see which screens that reaches, and "Recapture" is either one screen or everything.
- Right-click on a screen card opens a menu for the owner only, with testing actions (open to test, copy route,
  hide in captures). Sharing a screen, copying its link or image, recapturing it or opening its code need other
  places (Settings → Sharing, the version viewer, the inspector).
- Right-click on the empty whiteboard does nothing. There is no way to put a reference image, a text note or a
  label on the board next to the screens (board notes are comments: they get a number, a thread and tasks).

## Decisions

1. **The design system is detected per project, heuristically, with a config override.** From the checkout's file
   list (`git ls-files -co --exclude-standard`: tracked and untracked, ignored left out):
   - *token files*: `tokens.*`, `design-tokens.*`, `theme.*`, `variables.*`, `colors.*`, `typography.*`,
     `spacing.*` (css, scss, less, json, ts, js), and json/css/ts files under a `tokens/` or `theme/` folder;
   - *Tailwind*: `tailwind.config.{js,cjs,mjs,ts}`, and CSS files with a Tailwind v4 `@theme` block;
   - *CSS custom properties*: global stylesheets (`globals.css`, `global.css`, `index.css`, `app.css`, `main.css`,
     `styles.css`, `theme.css`, scss alike) that declare `--name: value` (`:root`, `@theme`, `[data-theme]`);
   - *shared components*: the first of `components/ui`, `design-system`, `packages/ui`, `libs/ui`, `ui-kit`,
     `src/ui` folders that has component files, else a top-level `src/components` or `components` folder;
     component files are `.tsx/.jsx/.vue/.svelte`, the name is the file name in PascalCase (`index` files take the
     folder's);
   - *Storybook*: a `.storybook/` folder and `*.stories.*` files (a component with a story is marked).
   `vibeboard.config.json` may set `designSystem: { tokens?: string[], components?: string[], storybook?: string |
   false }` (globs; each given key replaces that part of the heuristics; `storybook: false` turns it off).
2. **Tokens are read, never run.** CSS and SCSS: `--name: value;` and `$name: value;`. JSON: nested objects
   flattened with `-` (W3C `$value` / Style Dictionary `value` leaves). JS/TS (themes and Tailwind configs):
   `key: "value"` / `key: 12` pairs nested by braces, a heuristic (no evaluation, no imports followed). Grouped as
   *colour*, *type*, *spacing*, *radius*, *shadow* or *other* by value and name. Caps: 256 KB per file, 600 tokens.
3. **Which screens use what comes from the element maps.** Each screen's current shots' maps (every device) give a
   fingerprint: the app components (name and file, from the component table and the elements' sources), and the
   computed colours, font sizes and font families of its elements. A component is used on a screen when the map
   names its file (or, without a file, its name); a colour token when its value (normalised to `rgb()`) is one of
   the screen's colours; a font-size token by px (rem × 16); a font token by its first family. Spacing and the
   rest have no usage (computed padding is too noisy to match). Fingerprints are cached per map hash (maps never
   change).
4. **A design-system change marks the screens it reaches.** For the screens' current shots (the git state each
   image was last reproduced at), the files changed since then (`diff-tree` from the shot's tree to the working
   tree's, so uncommitted edits and new commits both count) that are design-system files. A changed component file
   reaches the screens whose maps use it (`component` precision); a token, Tailwind or global CSS file reaches the
   screens of the apps whose inputs cover it, else every screen (`app` precision). Storybook files reach none. The
   board shows a *Design* badge on those cards (owner) and the Design panel lists them.
5. **Recapture is the existing capture by screen.** *Recapture N screens* / *Recapture N selected* (checkboxes in
   the panel), *Recapture all screens* call `runner.capture({ screenIds })` / every flow, as the board's other recapture
   buttons do (`ctx.recapture`). New shots arrive as normal new versions with before/after in the version viewer.
6. **The screen menu grows, and guests get a safe part of it.** Owner: open to test (as today), *Share this screen*
   (a guest link that lands on the screen), *Comment*, *Recapture this screen*, *Open code* and *Components* (the
   innermost component's source, Part B; the version viewer's Components tab), *Versions and compare*, *Copy link*,
   *Copy image*, *Open full size*, open URL, copy route, hide in captures. Guests: *Comment* (when their link may
   comment), *Versions and compare*, *Open full size*, *Copy link*. Nothing a guest sees names code, paths or
   components. `ScreenMenu.tsx` stays the one menu; the keyboard shortcuts stay as they are.
7. **Right-click on the empty board opens a board menu**, at the pointer: *Add image…* (file picker), *Add text*,
   *Add sticky*, *Add label*, *Paste* (an image or text from the clipboard), *Comment here* (a board note, as
   comment mode does), *Recapture all*, *Fit the board*. Owner only for the adding and recapture items; a guest who
   may comment gets *Comment here* and *Fit*. ⌘V / Ctrl+V on the board (not in a field) pastes the same way, at the
   centre of the view.
8. **Board items are stored by the daemon**, owner-created: a new table `board_items` (migration v8), project-wide
   like board notes, drawn on explore pages (not on work pages, whose layout is narrowed), with position, size,
   kind (`image`, `text`, `sticky`, `label`), text, colour and an attachment (images reuse the comment attachment
   upload: type sniffed from the bytes, size limits, content-addressed). Guests see them read-only; the owner moves
   them by dragging, edits text in place (double-click), resizes images and deletes with a confirmation.

### Smaller decisions (made while planning)

- **Design system is owner-only, all of it.** Token files and component paths are code; even token values come
  from source files. Guests get no Design tab, no badge and a 403 from the route.
- **The share link lands on the screen.** `/g/<token>?to=/p/<slug>/board?screen=<id>`: the daemon accepts `to`
  only as a same-origin board path of a project the link covers (`/p/<slug>/…`, no `//`, no backslash, no
  scheme); anything else lands as before. The link is created like Settings → Sharing creates one (name, comment
  or view, expiry) and shown once.
- **Copy image** copies the shown shot's PNG (`ClipboardItem`), else offers the download; **Open full size** opens
  the image route in a new tab.
- **Item colours are a fixed palette** (`yellow`, `pink`, `green`, `blue`, `purple`, `gray`): no CSS from the
  client. Text up to 4,000 characters, 500 items per project, sizes clamped (40–4,000 board px).
- **Images on items must be images** (`image/*` attachments of the same project); PDFs are refused.
- **Guests read item images** through the attachments route: an attachment a live board item uses is visible to
  every viewer of the project.
- **One SSE event, no content**: `board.items.changed { projectId }`; clients refetch the list. A `BoardItem`
  carries no author at all (it stays in the database), so the list is the same for every viewer.
- **Detection is cached** per project for the working tree's tree hash, the newest shot and the config; the
  route answers within one scan (the file list is capped at 50,000 paths).

## API

```
GET    /api/p/:project/design-system                 DesignSystem (owner)
GET    /api/p/:project/board-items                   BoardItem[] (viewer: the same list for everyone, no author)
POST   /api/p/:project/board-items                   { kind, x, y, w?, h?, text?, color?, attachmentId? } → BoardItem (owner)
PATCH  /api/p/:project/board-items/:id               { x?, y?, w?, h?, text?, color? } → BoardItem (owner)
DELETE /api/p/:project/board-items/:id               { ok } (owner; the UI confirms)
GET    /g/:token?to=/p/<slug>/board?screen=<id>      guest landing on a screen
```

`DesignSystem = { source: "detected" | "config" | "none", files: DesignFile[], tokens: DesignToken[], components:
DesignComponent[], storybook: { dir, stories } | null, changes: DesignChanges, truncated }` with `DesignToken = {
name, value, group, file, line, screens: string[] | null }`, `DesignComponent = { name, file, story, screens }`,
`DesignChanges = { files: { path, kind, precision, screens }[], screens: string[] }`.
`BoardItem = { id, kind, x, y, w, h, text, color, attachment: Attachment | null, createdAt, updatedAt }`.

Config: `designSystem.tokens`, `designSystem.components`, `designSystem.storybook`. Event: `board.items.changed`.
Migration: v8 `board_items`. No new settings.

## UI

- **Design tab** (board sidebar, owner, next to Files and Git): a *Changed* block on top when design-system files
  changed (the files, the screens with checkboxes and an arrow that flies to each, *Recapture N selected*,
  *Recapture all screens*); then **Colours** (swatches, name, value, "3 screens"), **Type** (sample at its size),
  **Spacing** (bars), **Other**, **Components** (name, file, *story*, screens: click flies to the first, the file
  opens in the code viewer), and where it was found (detected / config, the files).
- **Screen cards**: a *Design* badge on screens a design-system change reaches (owner).
- **Screen menu**: the items of decision 6, grouped (open · share and copy · comment and compare · code ·
  capture), each disabled with a hint when it cannot run here (no shot, time travel, work page).
- **Board menu**: the items of decision 7 at the pointer.
- **Board items**: an image card (the image, resizable from its corner), a text block (no background), a sticky
  (coloured square) and a label (large bold text); the owner drags them, double-clicks to edit text, and has a
  small toolbar on hover (colour, delete). Guests see them as they are.

## Safety model

- Every new route is owner-only except `GET board-items` (viewer; items carry no author or path); the
  design-system route never answers a guest (403 from the router's default access).
- The new SSE event carries no content; guests receive it only for projects they may see.
- Board items take no HTML or CSS: text is shown as text, colours come from the palette, images are attachments
  served with `content-security-policy: sandbox` and `nosniff` as today.
- Deleting an item asks first (a dialog). Recapture never discards anything: new shots are new versions.
- The guest landing's `to` is a path on this daemon of a project the link covers, never a URL.

## Implementation plan

### C1. Design system detection (server, pure)

- `src/board/design.ts`: `scanDesignSystem` (file list → files by kind, with the config override),
  `parseTokens` (CSS/SCSS, JSON, JS/TS), `tokenGroup`, `componentName`, `mapFingerprint`, `tokenScreens`,
  `componentScreens`; `designSystem` config validated in `config-file.ts`, typed in `shared/config.ts`.
- Tests: heuristics on a temp repo's file list, override, parsing each format, grouping, normalising colours,
  fingerprints and usage.

### C2. Design system route and changes

- `DesignService` (board module): reads the file list and the files from the main checkout, the current shots'
  maps, the changes since each shot's tree; cache; `GET /api/p/:project/design-system`.
- Tests (board fixture): a token edit in the working tree reaches the app's screens; a committed component edit
  reaches the screens whose maps use it; Storybook files reach none; guests 403.

### C3. Board items (server)

- `board_items` in `schema.sql` + migration v8; `src/board/items.ts` (store, validation) and routes; the
  `board.items.changed` event (types, SSE filter); attachment visibility for item images.
- Tests: create/move/edit/delete, validation (kind, palette, sizes, text, attachment of another project or a PDF),
  guest read-only copies and 403 on writes, the event to guests without content, the migration.

### C4. Share a screen (server)

- `/g/:token?to=`: `guestLandingTo` (pure) validates the path against the link's projects.
- Tests: accepted paths, refused ones (`//evil`, `https:`, `\`, another project, not a board path).

### C5. Web

- API client and types; `web/src/board/design/` (store, panel, badge); `ScreenMenu.tsx` extended (owner and guest
  items, share dialog, copy image/link, recapture, code, components); `BoardMenu.tsx` (board context menu, paste);
  board item nodes in `layout.ts`/`nodes.tsx` (drag, edit, resize, delete with confirmation).
- Pure helpers unit-tested (`test/unit/web`): menu item lists for owner/guest, the paste reader, item layout.

## What was built, and what is left

Built as planned, with these choices made along the way (details in the files' header comments):

- **C1** `src/board/design.ts`: detection (token, Tailwind and stylesheet files, the shared components folder,
  Storybook), the `designSystem` config override (typed in `shared/config.ts`, validated in `config-file.ts`),
  token parsing for CSS/SCSS/Less, JSON (W3C and Style Dictionary) and JS/TS theme objects including Tailwind
  configs, `var()` aliases resolved for grouping and matching (the value shown stays as written), colour and length
  normalising, element-map fingerprints and usage. Without any element map, token usage is `null` (unknown), not
  "unused".
- **C2** `src/board/design-routes.ts`: `DesignService` (file list from `git ls-files -co --exclude-standard`, files
  read with `lstat` so symlinks are skipped, fingerprints cached per map hash, one cached answer per working tree,
  shots and config), the changes since each screen's current shots, `GET /api/p/:project/design-system`.
- **C3** `src/board/items.ts`, `board_items` in `schema.sql`, migration v8 (the table comes from `schema.sql`; the
  version moves with the schema), the `board.items.changed` event (passed to guests of the project), item images
  visible to every viewer (`comments/service.ts attachmentVisibleTo`).
- **C4** `/g/:token?to=` (`landingPath` in `daemon/server.ts`): printable ASCII only, a board or a page's board of a
  project the link covers, else the old landing.
- **C5** web: `menus.ts` (pure, tested: what each menu offers, links, sizes), `ScreenMenu.tsx` (the owner's menu
  gains share, copy link, copy image, open full size, open code for the element under the pointer, components,
  recapture; guests get a menu of their own; the share dialog), `BoardMenu.tsx` (the board menu on the pane and on
  lane/section/band/frontier backgrounds), `BoardItems.tsx` + `items.css` (the item node: drag, double-click to
  edit, colour, resize images keeping the ratio, delete with a confirmation; add, upload, paste), `itemsStore.ts`
  (items for every viewer, the design system for the owner, refetched on `board.items.changed`, `board.changed` and
  `git.changed`), `DesignPanel.tsx` + `design.css` (the Design tab and its phone sheet), the *Design* badge on cards
  of the base board, ⌘V / Ctrl+V on the board, `useNodeDrag.ts` (moved out of `nodes.tsx` so board items can use it
  without an import cycle), the version viewer opening on the Components tab (`setViewerIntent`).

Left for later:

- **Seen in a browser:** nothing of the new UI has been opened in a browser here (no build, no preview). It needs a
  pass after `npm run build` and a daemon restart: both menus at the pointer, the share dialog, copy image (Safari
  and Firefox clipboard permissions), board items (drag, edit, resize, toolbar placement at far zoom), the Design tab
  and its phone sheet, the Design badge.
- **Usage is heuristic.** Spacing, radius and shadow tokens are not matched to screens; colours match only exact
  computed values (a token changed to a new value no longer matches the old shots until they are recaptured); JS
  theme files are read by braces, so computed themes (`colors: palette.blue`) and `require`d presets are not seen.
  A token edit reaches every screen of the apps its file feeds (`app` precision): narrowing that by which screens
  used the old values would need the old file's tokens.
- **Changes are the main checkout's.** Worktree and work pages show the main checkout's design system and changes;
  shots captured at more than 30 distinct trees are only partly diffed.
- **The viewer's "…" menu** stays owner-only (guests have the viewer's own buttons); the board menu has no keyboard
  entry (Shift+F10 / the context-menu key) yet.
- **Board items:** no multi-select, no undo after delete (the row is soft-deleted, so a restore route would be
  small), no z-order control, project-wide only (not per page); deleted items' images stay readable by id like any
  unposted upload.
- **MCP:** agents cannot read the design system or board items yet (`get_design_system` would be the natural tool).

