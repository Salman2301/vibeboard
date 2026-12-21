# The design canvas: design first, then Build (Part F)

Status: being built. Decisions first, then the model, the API, the threads, the editor and who builds what.

vibeboard shows what the app looks like and turns a comment into a code change. It cannot yet start from a screen
that does not exist. This part adds a **design canvas**: Figma-style frames for web and mobile screens, drawn by the
owner or by an AI designer from a prompt, and a **Build** button that hands the frames to a T3 thread which writes
the real screens, the API and the database. The build's capture puts the real screens back next to their designs.

## The loop

1. **Design.** Open *Design* in the project nav. Draw frames (iPhone, Pixel, iPad, desktop, mobile web), or type
   "A habit tracker: today's habits, a habit's streak, settings" in the AI bar and watch frames appear. Edit them
   like in Figma: select, drag, resize, auto layout, text, colours, the project's own tokens and components.
2. **Wire it.** Link elements to frames (prototype). Say what elements do and show (Build tab: "Shows habits[] from
   the database", "Creates the habit"). Press Play to click through the flow on a device.
3. **Build.** Pick frames, *UI only* or *Full stack* (screens, API, database), press Build. A `build` thread
   implements them in a station, writes an e2e flow per screen and captures it.
4. **Compare.** The frame shows *Building · thread #12*, then *Try ready*. Compare puts the design and the captured
   screen side by side, as an onion skin or as a difference. Apply lands the try like any other.
5. **Iterate.** Change the design and build again, or comment on the built screen as before.

One obvious next step at each point. The canvas replaces nothing on the board; the board's Design tab (the
detected design system) stays, and its tokens and components also feed the canvas's Assets panel.

## Decisions

1. **The design is HTML.** A frame holds a tree of nodes; each node is one HTML element (`tag`) with a whitelisted
   inline `style` (camelCase CSS strings). The canvas renders the tree as real DOM, so flexbox *is* auto layout and
   what you see is what the HTML export shows. Agents write designs as HTML; the daemon parses it into nodes.
   Model: `src/shared/design.ts`.
2. **Two placements, like Figma.** A node with `position: absolute` is placed freely (`left`, `top`, `width`,
   `height` in px, relative to its parent box, which gets `position: relative`). Any other node flows inside its
   parent: a `display: flex` box is an auto-layout frame (direction, gap, padding, alignment), and dragging a flow
   child reorders it. Drawing into a frame without auto layout makes absolute children. Frames (top-level) are
   placed on the canvas by `x`, `y`.
3. **A frame is a screen with a screen id.** `screenId` (unique among the project's frames) is the screenshot name
   Build's e2e flow takes, so the built screen lands on the board under that id and the canvas can find it.
4. **Frames live in files, not the database.** `<home>/projects/<id>/design/frames/<frameId>.json`, one per frame,
   written atomically (tmp + rename), cached in memory. No schema migration: the owner's daemon runs from this
   checkout, and a migration would leave an older vibeboard unable to open `vibeboard.db`. Deleted frames move to
   `design/trash/` (the newest 100 files, 64 MB at most). Canvas renders (PNG) go to `design/snapshots/<frameId>.png` with the version they show.
5. **Versions per frame.** Every write bumps `version`. The canvas saves a frame with the version it edited; a stale
   version gets 409 `design_conflict` with the current frame, and the canvas takes the newer frame (an agent wrote
   it) and says so. Frame granularity means the owner and the AI designer can work on different frames at once.
6. **Everything is MCP.** The AI designer is a T3 thread (kind `design`) that writes frames with vibeboard's MCP
   design tools; external agents (Claude Code, Codex) use the same tools. Build is a T3 thread (kind `build`) that
   works like a change (`ask`): station or worktree, capture at turn end, tries, Apply.
7. **No HTML or script from clients reaches a page unsanitized.** Styles are whitelisted per property and value
   (no `url()` other than http(s), `data:image/*` and the project's attachment URLs; no `expression(`,
   `javascript:`, `<`). SVG markup keeps only geometric and presentation elements and attributes. Text is text.
8. **Web and mobile.** Frames carry a platform (`web`, `ios`, `android`) and a device preset
   (`DESIGN_DEVICES`). Web presets name the capture device of the same width so Compare lines up. Build maps a frame
   to the project's app of its platform (or the frame's `appId`); a platform with no app is reported, or scaffolded
   when the owner's notes ask.
9. **Owner edits, viewers look.** GET routes are `viewer` (guests see designs read-only); writes, generate and
   build are owner only.

## The model (src/shared/design.ts)

- `DesignFrame`: id (`frm_…`), name, kind (`screen` built, `component` reusable, `note` canvas only), x, y, width,
  height, device, platform, screenId, appId, route, start, notes, `root` (a box whose id is the frame id; its style
  is the frame's background, padding and layout, its width/height follow the frame's), build (last Build),
  updatedBy, version, createdAt, updatedAt.
- `DesignNode`: id (`n_…`), type (`box`, `text`, `image`, `icon`, `svg`, `input`), name, tag, style, children (box),
  text or spans (text), src/alt (image), icon (icon), svg (svg), attrs (input), shape (rect/ellipse/line, for the
  layer icon), hidden, locked, link (prototype: `{ to: frameId | "back", transition }`), spec (Build notes: role,
  action, data, notes), component (a project component's name).
- Icons: `src/shared/design-icons.ts` (names and 24×24 stroke glyphs), shared by the daemon (listed to agents) and
  the web app (drawn).
- Limits: `MAX_*` constants in design.ts.

## HTML ↔ nodes (src/shared/design-html.ts, src/shared/design-validate.ts)

Pure, shared by the daemon (MCP, import, export for Build) and the web app (paste, the UI kit, templates).

**`parseDesignHtml(html, opts)`** turns an HTML fragment (or a document: its body) into nodes:

- A frame's HTML is one root element sized to the frame. Its style becomes the frame root's style (width and height
  forced to the frame), its children the frame's content. Several top-level elements are wrapped in a default root
  (white, flex column).
- `img` → image; `input`, `textarea`, `select` → input; `svg[data-icon]` or `i[data-icon]` → icon; other `svg` →
  svg (sanitized); `hr` → box.
- An element with only text and inline formatting → a text node with that tag when the tag is a text tag (p, span,
  h1–h6, label, a, li, small, strong, em, code, pre, blockquote, figcaption); `div` → text tag `p`. A `button` (or
  another box tag) with only text → a box of that tag holding one text node (tag span, empty style: it inherits).
- Inline formatting inside text becomes `spans`: strong/b → fontWeight 700, em/i → italic, u → underline,
  s → line-through, code → monospace, a → href, span → its style, br → "\n".
- Box tags stay (unknown block tags become div). table/tr/td become div boxes keeping `display: table…`.
- Dropped: script, style, iframe, object, embed, link, meta, template, noscript, canvas, video, audio, and every
  `on*` attribute.
- Attributes read: style, `data-id` (kept when valid and unused, so a round trip keeps node ids), `data-name`,
  `data-icon`, `data-link-to` (a frame id, or a frame name or screen id that the caller resolves, or "back"),
  `data-link-transition`, `data-role`, `data-action`, `data-data`, `data-notes`, `data-component`, `data-shape`,
  `data-hidden`, `src`, `alt`, `placeholder`, `value`, `type`, `href`.
- Whitespace collapses as browsers do (not in pre); entities decode (named common ones and numeric).
- Layer names: `data-name`, else from the tag and text ("Heading", "Button", "Sign in").

**`frameToHtml(frame, { document, ids })`** and **`nodeToHtml(node, { ids })`** write the tree back: inline styles
(kebab-case), the meta as the same `data-*` attributes, icons as inline `<svg data-icon>`, spans as span/strong/a,
"\n" as `<br>`. `document: true` wraps it in a full page: viewport meta at the frame width, the CSS reset below,
Google Fonts links for known families the frame uses, body margin 0. `ids: true` writes `data-id` on every element.

**The CSS reset** (canvas, export and preview use the same rules: `DESIGN_RESET_CSS` for pages, `designResetCss(scope)`
for the canvas, Play and the Assets previews): `*, ::before, ::after { box-sizing: border-box; margin: 0; padding: 0;
border: 0 solid; }`, headings and p inherit font size, weight, line height and letter spacing, code is plain
monospace, lists have no markers, links (hover too) inherit colour and decoration, buttons and inputs inherit font and
colour and have no background (buttons keep the browser's centred text), img and svg are blocks with no max-width,
`font-family: Inter, system-ui, sans-serif; line-height: 1.4; font-feature-settings: normal` on the root. The rules
also undo what the app's own stylesheet adds on the canvas, so the canvas, the export and the Build PNG match. A page
export always loads Inter. AI-written HTML must set sizes and weights explicitly; the guide says so.

**`sanitizeFrameInput`, `sanitizeNode`, `sanitizeStyle`, `sanitizeSvg`** (design-validate.ts) check and normalise
what clients send. They throw `DesignValidationError` (a plain Error subclass with a `code`); the daemon answers 400.
`sanitizeStyle` turns the `inset` shorthand into top, right, bottom and left. `sanitizeSvg` writes each attribute
once (`href` and `xlink:href` are one), and `href` only to a fragment. The canvas parses the result again in the DOM
and re-checks it against the same whitelists (`web/src/design/svg.ts`); a clipboard paste goes through
`sanitizeFrameInput` and `sanitizeNode` first (`web/src/design/payload.ts`).

## HTTP API (src/design/routes.ts; web: web/src/api/client.ts)

| Method and path | Access | Body → result |
| --- | --- | --- |
| GET `/api/p/:project/design` | viewer | → `DesignDoc` |
| GET `/api/p/:project/design/frames/:id` | viewer | → `DesignFrame` |
| POST `/api/p/:project/design/frames` | owner | `DesignFrameInput` → `DesignFrame` (screenId taken: suffixed) |
| PUT `/api/p/:project/design/frames/:id` | owner | `DesignPutBody` → `DesignFrame` (upsert: a missing frame with baseVersion null is created); 409 `DesignConflict`; 400 `screen_id_taken` |
| DELETE `/api/p/:project/design/frames/:id` | owner | → `{ ok: true }` |
| POST `/api/p/:project/design/batch` | owner | `DesignBatchBody` → `DesignBatchResult` (all or nothing) |
| POST `/api/p/:project/design/import` | owner | `DesignImportBody` → `DesignFrame` |
| GET `/api/p/:project/design/frames/:id/html` | viewer | → `text/html` standalone document (`?ids=1` adds data-id) |
| PUT `/api/p/:project/design/frames/:id/snapshot?version=n` | owner | PNG bytes → `{ ok: true }` |
| GET `/api/p/:project/design/frames/:id/snapshot` | viewer | → `image/png`, 404 when none or stale |
| POST `/api/p/:project/design/generate` | owner | `DesignGenerateBody` → `Task` (kind design) |
| POST `/api/p/:project/design/build` | owner | `DesignBuildBody` → `Task` (kind build) |

Every write emits `design.changed` with `{ frames: { [id]: version | null } }`; the web app refetches the frames
whose version it does not have.

## MCP tools (src/design/mcp.ts)

All take `project` (slug or id) like the other vibeboard tools; writes take an optional `task_id` (the vibeboard
thread calling, recorded as `updatedBy`).

- `design_guide`: the HTML rules above in agent words, the device presets, the icon names, the project's design
  tokens (colours, type, spacing, radius) and component names, and the frames on the canvas. Call it first.
- `design_list_frames`: every frame: id, name, kind, platform, device, size, screenId, route, node count, build,
  updatedAt.
- `design_read_frame`: one frame as HTML with `data-id` on every element, its notes, links and specs, and its
  latest canvas render as an image when the render is of the current version.
- `design_create_frame`: name, html, platform, device (or width/height), screen_id, route, notes, kind, start, x, y.
  No x/y: placed right of the rightmost frame, 120px apart.
- `design_update_frame`: frame_id and any of html (replaces the content; data-id keeps nodes), name, device, width,
  height, platform, screen_id, route, notes, start, kind, x, y.
- `design_edit_nodes`: frame_id and edits `[{ node_id, text?, style? (merged; "" removes a property), name?,
  html? (replaces the node), insert_html? with position (before, after, first, last), delete?, link_to?, spec? }]`.
- `design_delete_frame`: frame_id.
- `design_build`: frame_ids, scope, notes → starts a build thread (the same as the Build button).

Resource: `vibeboard://p/<slug>/design` (the frames overview).

## The threads (src/tasks)

**design** (the AI designer). Runs in the main checkout with no worktree and, like `question`, always
`approval-required`: vibeboard's MCP tools are allowed, so it draws without waiting, but it asks before it edits a
file or runs a command there (git safety). The Prompts editor shows "Always asks first" for it (and for `question`)
instead of a runtime mode, and the daemon refuses a runtime mode saved for either. It captures nothing: its turn end
settles it `answered` (the UI says "Designed": `taskStateMeta` in the chips, the palette, Activity and the nav). Title
"Design: <first line>". Prompt `prompts/design.md`: call `design_guide`, draw one frame per screen with real
content, wire links, annotate data and actions, look at the renders, never edit repo files. Launch args:
`LaunchArgs.design.{ platform, device, frameIds }`; frames to rework and the other frames on the canvas are listed.

**build**. Like `ask`: forks per the task mode (station or worktree), prewarms, captures at turn end, tries, Apply.
Title "Build: Home, Habit +2". `LaunchArgs.design.{ frameIds (required), scope, notes }`; the PNGs the canvas
rendered come as `attachmentIds`. The prompt (`prompts/build.md`) lists each frame: screen id, platform, device,
app (matched by platform or appId), route, notes, navigation, element specs, components and the HTML (each frame's
HTML capped at 40 000 characters, `htmlTruncated` past that). The turn-end capture's asked screens are the frames'
screen ids. After launch, `design.markBuilt` records `{ taskId, taskNumber, scope, at }` on the frames.

## The editor (web/src/design)

Route `/p/:slug/design` (owner; guests read-only), loaded on first use (its own bundle). Nav: a **Design** section at
the top of the project nav with one row, *Canvas*, and the frame count. The canvas takes the whole window: on this
page the project nav floats below the top bar (the top bar's pages button or ⌘\ opens it) even when it is pinned
elsewhere; the pin stays saved.

**Layout (desktop):** a 44px top bar (back to the board, the canvas name, the tools in the middle, zoom, Play,
Code, save state and the primary **Build** button on the right); a left panel (Layers and Assets tabs, resizable);
the canvas; a right panel (the inspector: Design, Prototype, Build tabs, resizable); a floating AI bar at the bottom
centre. **Phone:** the canvas full screen, a top bar (back, name, Play, Build), a bottom tool strip (select, hand,
frame, text, shape, AI, layers, inspect), Layers and the inspector as sheets, touch: one finger pans the empty
canvas, taps select, a drag on a selected node moves it, two fingers pinch and pan.

**Canvas.** An infinite surface with a world transform (pan and zoom 2%–6400%), a dot grid that thins out as you
zoom out, frames as real DOM. Frame labels above frames (name, device; click selects, drag moves, double-click
renames) with the build status chip. Wheel and two-finger trackpad pan; ⌘/ctrl + wheel and pinch zoom at the
pointer; space-drag, middle-drag and the hand tool pan; ⇧1 fits everything, ⇧2 fits the selection, ⌘0 / 0 is 100%.

**Selecting.** Click selects the topmost node at the pointer within the current scope (a frame's direct children
first, like Figma); ⌘-click selects the deepest; double-click goes one level in (or edits a text); Enter selects
the children, ⇧Enter or Esc the parent; ⇧-click adds and removes; drag on empty canvas or a frame's empty area draws
a marquee; ⌘A selects all siblings. Hover outlines what a click would select; ⌥ while hovering measures the
distances to the hovered node.

**Moving and resizing.** Drag moves absolute nodes and frames, snapping to the edges and centres of siblings and
the parent (red guides and spacing labels; 6 screen px), ⇧ locks the axis, ⌥-drag duplicates. A flow child dragged
inside an auto-layout parent reorders (a blue insertion line); dragged out of it, it becomes absolute in the box it
lands on. Eight handles resize (⇧ keeps the ratio, ⌥ from the centre); W×H shows under the selection. Arrow keys
nudge 1px, ⇧ 10px. Frames resize with their root.

**Tools.** V move, H hand, F frame (with the device presets in its menu; click places a preset, drag draws a custom
size), R rectangle, O ellipse, L line, T text (click: auto-width text; drag: fixed width), I image (file picker or
paste; uploaded as a project attachment). Drawing inside a frame makes a child of the box under the pointer.

**Editing.** ⌘Z / ⇧⌘Z undo and redo (drags and slider scrubs merge into one step); ⌘C ⌘X ⌘V copy, cut and paste
(nodes as JSON in an in-app and the system clipboard; pasting HTML text imports it; pasting an image makes an image
node); ⌘D duplicate; Delete; ⌘G group into a box, ⇧⌘G ungroup, ⌥⌘G frame the selection; ⇧A adds auto layout
(direction from the children's arrangement); ⌘] ⌘[ forward and backward, ⌥⌘] ⌥⌘[ to front and back; ⇧⌘H hide
(the nodes stay selected, so ⇧⌘H shows them again), ⇧⌘L lock; ⌘R rename; P plays from the selected frame;
⌘Enter builds the selected frames; ⌘/ shows the shortcuts. Right-click opens the same actions plus *Build this
frame*, *Ask AI to change this*, *Play from here* and *Compare with the built screen*.

**Saving.** Each changed frame saves 500 ms after the last change (PUT with its version); the top bar shows Saved,
Saving or Offline (retries). A 409 takes the daemon's frame and toasts "Updated by the AI designer". `design.changed`
refetches frames whose version moved and that have no unsaved local changes.

**Left panel.** *Layers*: the tree of frames and nodes with type icons, expand and collapse, select (⇧/⌘), rename
(double-click), hide and lock on hover, drag to reorder and reparent, the selection scrolled into view, a filter.
*Assets*: the UI kit (common, web, iOS, Android: buttons, inputs, cards, nav bars, tab bars, list rows, toggles,
segmented controls, sheets, heroes, pricing, footers, tables, charts), screen templates (sign in, sign up,
onboarding, feed, profile, settings, checkout, dashboard, landing, pricing, empty and error states), the project's
design system (colour tokens as swatches that fill the selection, type tokens, component names that insert a
named placeholder with `component` set), the icon set (search, click to insert), images (upload). Drag or click
inserts into the selected frame or at the canvas centre: in an auto layout box right after the selected child, or
above a trailing tab bar, nav or footer (`flowInsertIndex`); elsewhere centred. Kit and templates are HTML parsed
with parseDesignHtml. New frames go right of the rightmost frame, top-aligned with it (the daemon places agents'
frames the same way).

**Inspector.** *Design*: align and distribute; for frames the device preset, orientation, platform, kind, screen
id, app, route, start, clip content; position and size with lock ratio; resizing in auto layout (fixed, hug, fill);
auto layout (direction, wrap, gap, padding per side, alignment grid, space between); radius (per corner); opacity
and blend; fill (solid, gradient, image; project colour tokens; hex and alpha; the EyeDropper API where there is
one); stroke (colour, width, style, sides); effects (drop and inner shadows, layer and background blur);
typography (family with common Google fonts, weight, size, line height, letter spacing, align, decoration,
case); image (source, fit); icon (name, size, colour, stroke); the HTML tag; export (PNG, HTML). Mixed values show
"Mixed". *Prototype*: on tap go to a frame or back, with a transition; the frame's start flag. *Build*: the screen's
status (the same as its chip, with its next step) and a *Build* button; role, action, data and notes of the element,
the project component it stands for, and the frame's notes and route.

**AI bar.** "Describe a screen or an app…", platform chips (iOS, Android, Web), the device, the model, attach the
selected frames (rework them), suggestions for an empty canvas. Generate starts a `design` thread; the bar shows its
live line and its last message, frames appear as the agent writes them, and *Open thread* opens it on the board.

**Build dialog.** The frames (the selected screens, else every screen frame) with their screen ids and target app,
the scope (UI only, Full stack), notes for the builder, the build annotations it found, the model. Build renders
each frame to PNG (SVG foreignObject; images that would taint the canvas are left out), uploads the PNGs as
attachments and starts the thread. The frames then show the build's state.

**Frame status.** Draft; Designing (a design thread wrote it last and still works); Building (thread #n and its
live line); Try ready (Review opens it on the board); Built (the board has the screen); Failed. *Compare* (Built or
Try ready): the design and the latest shot of the screen side by side, as an onion skin (slider) or as a difference.

**Play.** A full-screen prototype on a device bezel (phone, tablet or browser chrome), starting at the frame marked
start (or the selected one): links navigate with their transitions, Esc leaves, arrows step through frames.

**Code.** The selected node or frame as HTML (export), with Copy, and *Open in a new tab* (the HTML route).

## Look

Calm, Paper-like, in vibeboard's tokens (web/src/styles/tokens.css): the board's off-white canvas and dot grid,
white panels with hairline borders, 12px UI text, compact 28px rows, icons from the UI kit, the indigo brand colour
for selection and handles (light-dark aware), lime only where the board already uses it. No gradients or glows in
the editor chrome. Dark theme through the same tokens.

## Who builds what (the parallel build)

| Package | Owns | Depends on |
| --- | --- | --- |
| D1 daemon design module | `src/design/**` (new module: store, routes, mcp, index), `src/shared/design-html.ts`, `src/shared/design-validate.ts`, registering the module in `src/daemon/main.ts`, a design-system accessor on BoardService if the guide needs one, `test/unit/design/**`, `test/unit/shared/design-*.test.ts` | design.ts, context.ts (DesignService), tasks.launch |
| D2 design and build threads | `src/tasks/**` (kinds design and build: validation, plan, vars, prompts, turn end, markBuilt), `test/unit/tasks/design-build.test.ts`, the small web changes the new kinds need in `web/src/task/**` and `web/src/board/AskBar.tsx` | design.ts, ctx.services.design |
| W1 editor core | `web/src/design/**` except `panels/**` and `flows/**` (store, sync, canvas, rendering, interactions, shortcuts, page shell), the route, the nav row, `web/src/api/client.ts` design functions, `web/src/state/live.ts` design.changed | design.ts, design-icons.ts |
| W2 panels | `web/src/design/panels/**`, `web/src/design/library/**` (UI kit, templates) | W1's store, design-html.ts |
| W3 AI, Build, Play, Compare, phone | `web/src/design/flows/**`, the phone layout, the command palette entry, links from the board to frames | W1's store, the API |

## Tests

Unit (node:test): design-html parse and export round trips, sanitizers (hostile input), the store (versions,
conflicts, batch, limits, files on disk), the routes (access, 409, import), the MCP tools, the design and build
kinds (validation, plan, prompt rendering, turn end, markBuilt). The web app has no unit tests; it is checked with
`pnpm typecheck`, `pnpm build` and by driving it in Chromium.
