# Devices and capture: one screen, several screen sizes

Status: decided, not built. Implementation plan below the decisions.

## Problem

A web project that wants its screens at desktop, tablet and phone sizes today needs three apps in
`vibeboard.config.json`, three folders of identical specs, and screen ids prefixed per size
(`mobile-dashboard`), because a screen is one id with one history. The three sizes land in three
board sections, so nobody sees the phone layout of a screen next to its desktop layout.

Full-page shots have their own problems:

- Long pages and lists run to tens of thousands of pixels.
- Apps whose page scrolls inside a `<main>` (not the document) give a one-screen "full page".
- Drawers and wide tables scroll inside themselves: the shot never says there is more.
- Fixed elements (a push prompt, a chat button, dev tools) are drawn where they sit on the first
  screen, so they float over content in the middle of a long shot.
- Dev overlays (TanStack Router devtools) show up in every shot.

## Decisions

1. **Device is a dimension of a screen.** A screen (`dashboard`) has one capture per device
   (desktop, tablet, mobile), each with its own version history. Flows are written once; vibeboard
   runs each flow once per device. Web (Playwright) apps first; the model stays generic.
2. **Board-wide device toggles.** Desktop / Tablet / Mobile, any combination, in the board toolbar,
   kept in the URL (`?devices=desktop,mobile`) so a shared link opens the same view.
3. **Side by side at the same scale.** The checked devices render next to each other on the screen's
   card, in CSS pixels at one scale, tops aligned, always ordered desktop → tablet → mobile.
   Comments pin to the device shot they were made on.
4. **Full page, folded.** Captures are full page up to 10 screen heights (a marker says where it was
   cut). Cards show a fold (the first screen or two) with "Show full page"; the version viewer
   shows everything; a comment pinned below the fold unfolds the card.
5. **Scrolling.** When the document does not scroll but a container fills the screen and does, that
   container is the page: it is captured at full height. Other scroll containers (drawers, tables)
   are captured as seen, with a marker: "scrolls ↓ 2,140 px more" / "scrolls → 600 px more".
6. **Hidden elements.** Known dev overlays are hidden by default (TanStack Router/Query devtools,
   Vite's error overlay, the Next.js dev indicator). A project adds its own with `capture.hide`
   selectors, or from the board: "Hide in captures" on an element of a shot. A shot says how many
   elements were hidden, and which.
7. **Fixed and sticky elements.** The first screen is captured exactly as a user sees it, fixed
   elements included. The rest of the page is captured with fixed and sticky elements hidden, and
   joined under a fold line. Nothing fixed floats over content further down.

### Smaller decisions (made while planning)

- **The primary device is stored as `''`.** An app's first device (desktop for web) keeps today's
  shots and their history: existing shots have `device = ''`, and ingest stores the primary device
  as `''`. Only the extra devices get an id. No backfill, no broken histories.
- **Devices come from a registry, per app.** `apps.<id>.devices: ["desktop", "tablet", "mobile"]`
  (or `{ id, viewport, deviceScaleFactor, isMobile, hasTouch }` for a custom one). Without it a
  web app has one device, desktop: every existing project behaves as today. Presets use Chromium
  devices and never set `userAgent` (repos set their own to get past "HeadlessChrome" blocks).
- **One browser per device.** The wrapper config expands only the repo's first Playwright project
  into one project per device (`<project>@<device>`). Today a repo with chromium/firefox/webkit
  runs all three and keeps one; with devices that would triple again.
- **A flow's outcome is per device.** A flow can pass on desktop and fail on mobile; the failure
  names the device, health counts per device.
- **Pins are stored in % of the full image** (today: % of the card's crop, which already puts
  pins in the wrong place on annotated images agents receive for tall shots). Old pins are marked
  `crop` and converted on read.
- **Capture settings are part of a shot's identity.** A `capture_key` (runtime version, device
  preset, hide list, cap) is stored per shot; a recapture whose key differs is a new version, not
  "flaky". Without it the new pipeline, a device preset change or a "Hide in captures" click would
  be filed as flaky forever.
- **Board-added hides are machine-local.** "Hide in captures" writes vibeboard's setup store for
  the project (never rewrites the repo's `vibeboard.config.json`); `capture.hide` in the config is
  for selectors a team commits. Both reach the runtime as `VIBEBOARD_CAPTURE` env.
- **Hide selectors are CSS.** The element map's selectors are Playwright locators
  (`getByTestId(...)`); the board stores a CSS form (`[data-testid="x"]`, else a short CSS path),
  and the runtime hides with `page.screenshot({ style })` plus a pre-count of matches.
- **Saved card positions belong to the primary-only view.** With more than one device checked the
  board lays itself out (as narrowed boards already do), so dragging in one view never scrambles
  another.
- **Images get a scaled/cropped route** (`/images/:file?w=&fold=`): cards and thumbnails load the
  fold at card size, not a 25,000 px PNG. The decoded-image cache is bounded in bytes, not count.
- **Comment links carry the device.** A copied comment link opens with that comment's device
  checked.

## Implementation plan

Six steps, each shippable and verified before the next: typecheck (`npm run typecheck`), unit
tests (`npm test`), and a real capture of a project. The working tree has uncommitted work in
`board.ts`, `execute.ts`, `flowrun.ts`, `playwright.ts`, `mcp.ts`, `store.ts`, `vars.ts`, the
prompts, `App.tsx` and `Thread.tsx`: every step builds on it and keeps it.

### 1. Foundations (no visible change)

- Pins in full-image %: `comments.pin_space` (`crop` for existing rows), conversion on read and
  in `renderAnnotated`/`pinOnTarget`; card clicks recorded against the full image box
  (`nodes.tsx`, `Pins.tsx`, `ElementOverlay.tsx`, `AnnotateSurface`).
- `shots.capture_key`; the flaky path in `ingestNow` only applies when the key matches.
- Image route `?w=&fold=` (pngjs crop + `images.scaled`); byte-bounded decode cache.
- Tests: pin conversion, flaky vs capture-key, image route.

### 2. Capture pipeline (`shot-runtime.mjs`, `helpers.ts`, `helpers-text.ts`)

- New runtime `capture(page, testInfo, name, opts)`: scroll to top (page and main scroller),
  apply the hide list (built-in dev overlays + `capture.hide` + local hides) via
  `screenshot({ style })` and count matches, detect and expand the main scroller
  (`setViewportSize`, settle, restore), full-page shot clipped to 10 screens, fixed/sticky hidden
  below the first screen (two shots composited with pngjs only when needed), restore scroll.
- Map v2: `scrollers` (box, more ↓/→ px), `hidden` (count, selectors), `cut` (full height),
  `fold` (first-screen height), `viewport`, `dpr`; `sanitize`/`sanitizeMap` keep them.
- `shot()` helper delegates to `capture()` when the runtime has it (old repo helpers keep working:
  they take their own screenshot, then the map).
- Tests in `shot-runtime.test.ts` (Chromium): main scroller, markers, hide count, fixed/sticky
  below the fold, the cap.

### 3. Devices in the data model

- `shots.device` + `viewport_w/h`, `dpr`, `fold_y`, `cut`, `hidden_count` (migration v5; unique
  version index on `(project, screen, device, version)` in `POST_MIGRATION_SQL`).
- Ingest, `version_seq`, supersede, masks, flaky check, candidates: per `(screen, device)`.
- `BoardScreen` keeps `current`/`versions` (the primary device: untouched consumers keep working)
  and gains `devices: Record<device, { current, versions, candidates, stale }>`.
- `ScreenDetail` versions per device; `comments.device` derived from the shot.
- Tests: migration, per-device histories, legacy `''` rows.

### 4. Devices in the runner

- Config: `devices` per app + validation; `capture` block (`hide`, `maxScreens`).
- `wrapperConfigSource`: per-device projects from the first base project; `outcomesFromReport`
  maps `projectName` → device, dedupes per `(device, name)`, outcome per device.
- `VIBEBOARD_CAPTURE` env (hide list, cap, device); open mode takes a device.
- `vibeboard capture --device`, MCP `capture({ devices })`, `open_screen({ device })`.
- Tests: wrapper source, report parsing per device (update `playwright-maps`/`-failure` tests).

### 5. The board

- `?devices=` (pure parse/order module, tested), `DeviceFilter` in the top bar.
- Cards: one column per checked device at one CSS-px scale, tops aligned; fold with "Show full
  page"; pins, annotations and the element overlay per column; draft pins per device.
- Markers on shots: cut-off line, fold line, "scrolls ↓/→ N px", "N hidden".
- "Hide in captures" in the screen menu and the inspector (owner).
- Version viewer: device switcher, full-page scroll; thread header names the device; comment links
  include the device; sidebar/home/runs thumbnails use the scaled route.

### 6. Everything else that reads screens

- MCP `board_overview`/`get_screen`/`screen_text`/`compare_shots`: per device; tasks, tries,
  apply, regressions, PR tables: keyed by `(screen, device)`; prompt variables and prompt texts
  name the device; guest views scrub every device's shots.
- Then a project that copied its flows per device (`board-tablet/`, `board-mobile/`, `mobile-`/`tablet-`
  prefixes) can move to one app with three devices.

### Rollout notes

- Server changes need the daemon restarted, and a cloudflared quick tunnel gets a new address on
  restart (guest links change). A reserved zrok share keeps one address.
- The first capture after step 2 makes a new version of every screen (new capture key), on
  purpose.
