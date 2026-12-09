# Local environment, board annotations, auto-seeded sign-ins and item delete (Part D)

Status: built (D1–D4), not yet tried in a browser. Decisions first, then the API, the UI, the safety model; what was
built per stream, what is left and how to try it are at the end. Follows Part C (docs/plans/design-system-and-menus.md):
annotations are board items (its `board_items` table), and the item delete fixes its toolbar.

Four streams were built side by side in one working tree and then put together:

- **D1 Item delete**: board images and stickies could not be deleted (their toolbar was clipped).
- **D2 Annotations**: draw on the whole board with a pen and shapes.
- **D3 Local environment**: run the app's backing services with Docker so captures never depend on production.
- **D4 Auto-seed with AI**: a T3 task writes a seed script and creates one test sign-in per signed-in role.

## Problem

- The hover toolbar of image and sticky items (with its Delete button) sat above the card and was cut off by
  `overflow: hidden`, so those items could not be deleted. There was no keyboard or right-click way either.
- The owner cannot mark up the board: circle a screen, draw an arrow between two, scribble a note. Items (Part C)
  are boxes of text or an image.
- Captures run the app against whatever its `.env` points at, often a hosted or production database. Nothing in
  vibeboard helps run the database, auth and queues locally, and nothing says whether Docker is even there.
- Signed-in roles need a test account each (Setup → Sign-ins). Today the owner creates them by hand and types the
  passwords in.

## Decisions

1. **Delete works from three places, each asking first.** The toolbar's trash button (all kinds), Delete or
   Backspace on the selected item (a click selects it: a ring, the toolbar stays), and a right-click item menu
   (*Edit the text*, *Open full size* for images, *Delete from the board…*). One confirmation and one menu per board
   (`BoardItemsHost`), not per item, so a press on the dialog's backdrop never reaches the item behind it. A failed
   delete puts the item back; a 404 (deleted in another tab) counts as done; items deleted in this tab stay out of
   later fetched lists.
2. **Annotations are board items** of two new kinds, `drawing` (a pen stroke) and `shape` (`ellipse`, `rect`,
   `arrow`, `line`). Their geometry is `BoardItemData` JSON in a new `board_items.data` column (migration **v9**):
   a stroke width in board px and points in 0..1 of the item's box. They pan and zoom with the screens they mark,
   use the same `board.items.changed` event, and every viewer sees them; only the owner draws, moves or deletes.
3. **Annotate mode** comes from the top bar's *Annotate* button, the board menu's *Annotate* entry or **D**. A
   floating toolbar: Select (V), Pen (P), Ellipse (O; shift: circle), Rectangle (R; shift: square), Arrow (A), Line
   (L; shift snaps to 45°), ink colours, three stroke sizes, Undo (⌘Z / Ctrl+Z: your last mark of this session, or
   the last one you deleted), Delete, *Clear all* (asks first; the marks go only once the daemon confirms). Esc
   drops the selection, then leaves. While a drawing tool is on a left press draws (wheel and pinch still pan and
   zoom); a second finger cancels the stroke in progress, so a pinch never leaves a stray mark. Annotate mode can
   only be on where a drawing layer is mounted: not on work pages, in compare mode or read-only.
4. **Ink is its own palette**: `red`, `orange`, `yellow`, `green`, `blue`, `pink`, `ink` (the theme's text
   colour). Text items keep their palette. Annotations count apart from items (1,000 per board), may be up to
   100,000 px across (drawn zoomed far out) and are refused, not clamped, outside 40–100,000 px.
5. **The local environment is a module** (`src/localenv`, `ctx.services.localEnv`), loaded after setup. It
   reports Docker (installed, running, compose v2, which runtime: Docker Desktop, OrbStack, Colima, Rancher Desktop,
   Podman, Engine) with install or start hints for macOS and Linux; detects the stack (compose files at the root,
   `docker/` and `.devcontainer/`, `supabase/config.toml`, Prisma, package scripts that start, seed or migrate a
   database, the env example's local keys); and runs Start / Stop / Seed in the project root, one action at a time
   per project, in the background, with timeouts and redacted, capped output.
6. **`localEnv` in vibeboard.config.json** wins over detection: `{ enabled?, compose?, up?, down?, seed?, env? }`.
   Only the config's `env` ever reaches captures (an example file's values are shown, never applied). A detected
   foreground `docker compose up` (no `-d`, `--detach` or `--wait`) is listed but never used as Start: Start falls
   back to `docker compose -f … up -d`. Script names that are not plain are shell-quoted.
7. **Captures use the local environment when switched on**: this machine's *Use for captures* switch (Setup page),
   else `localEnv.enabled`. Then `localEnv.env` (with `${…}` templates filled) goes over each dev server's and
   bundler's env and into the flows' env, before the sign-ins' and production-data env.
8. **The local env's Seed runs only against this machine.** `seedTargetProblem`: `localEnv.env` must be set, and
   every database or service variable (a `postgres://`, `redis://`… value, or a `*_URL`/`*_URI`/`*_DSN`/`*_HOST`
   key named after a database, Supabase or Redis) must point at localhost, 127.x, `::1`, 0.0.0.0,
   `host.docker.internal`, `*.localhost`, a socket or a file. With production data it must also set a database URL
   and *Use for captures* must be on. Messages name keys, never values.
9. **"Set up with AI"** (Local environment card) launches an `ask` task with the `localenv.md` prompt: add a
   compose file, a seed and an env example as a try, local defaults only. It always gets its own worktree, also in
   root task mode (an internal `LaunchArgs.worktree`, never read from HTTP).
10. **Auto-seed with AI is a new task kind, `seed`** (prompt `seed.md`, Setup → Sign-ins). The agent finds how the
    app creates users, writes an idempotent seed script (the task's try), runs it against a local or dev
    environment and hands the accounts in with a new MCP tool, `submit_accounts`.
11. **Passwords never pass through the agent.** On start the daemon writes `<home>/projects/<id>/seed.env` (0600,
    outside the repo): each role's `<ROLE>_EMAIL` and a generated `<ROLE>_PASSWORD`. The agent runs
    `set -a; . "<file>"; set +a; <seed command>` and never reads the file out. `submit_accounts` takes `{ role, email }`
    only (a password field is refused) and the daemon reads each password back from seed.env into the same
    `accounts.json` the Sign-ins card writes. seed.env goes when the task closes (checked lazily) or the launch fails.
12. **One seed task at a time, one rule for button and server** (`seedOpenReason`): while the newest seed task is
    running, or done but not applied or discarded, a new start is refused with 409 `seed_running` and the button
    says why. `submit_accounts` is accepted only from the seed task's own worktree (the caller's cwd).
13. **Production data needs a local environment to seed** (`seedBlocked`): a production-data project (also an
    unconfirmed proposal that says so) needs a configured `localEnv` whose env passes the local env's own Seed rule
    (decision 8). The integration pass added that last part, so both seeds follow one rule.

## API

```
GET    /api/p/:project/board-items                    BoardItem[] (viewer) — now with drawings and shapes
POST   /api/p/:project/board-items                    { …, data? } → BoardItem (owner; data for drawing/shape)
PATCH  /api/p/:project/board-items/:id                { x?, y?, w?, h?, text?, color?, data? } → BoardItem (owner)
POST   /api/p/:project/board-items/clear-annotations  { confirm: true } → { ok, removed } (owner)

GET    /api/p/:project/local-env[?fresh=1]            LocalEnvStatus (owner)
POST   /api/p/:project/local-env/up                   LocalEnvStatus (owner; runs in the background)
POST   /api/p/:project/local-env/down                 { confirm: true } → LocalEnvStatus (owner)
POST   /api/p/:project/local-env/seed                 { confirm: true } → LocalEnvStatus (owner; 409 production_data / local_env_required)
GET    /api/p/:project/local-env/logs?lines=N         { output, truncated } (owner; ≤ 2000 lines, redacted)
PUT    /api/p/:project/local-env/use                  { use: true | false | null } → LocalEnvStatus (owner)
POST   /api/p/:project/local-env/setup-task           { model? } → Task (owner)

GET    /api/p/:project/setup/seed                     SeedStatus (owner)
POST   /api/p/:project/setup/seed                     { model?, confirm: true } → Task (owner; 409 seed_blocked / seed_running)
MCP    submit_accounts { accounts: [{ role, email }], task_id?, project? }   (from the seed task's worktree only)
```

Types: `BoardItemKind` + `drawing | shape`, `BoardItemData = { stroke, shape?, points: [x, y][] }`, `BoardShape`,
`BOARD_INK_COLORS`, `ANNOTATION_KINDS` (src/shared/types.ts); `LocalEnvConfig`, `LocalEnvStatus` (with
`seedProblem`), `LocalEnvSummary` (with `seedTarget`), `LocalEnvApi`, `DockerStatus` (src/shared/localenv.ts);
`SeedStatus`, `SeedLocalEnv` (with `targetProblem`), `seedBlocked`, `seedOpenReason` (src/shared/seed.ts).
`TaskKind` and `PromptName` + `seed`. Config: `localEnv`. Migration: **v9** `board_items.data` (schema.sql in step).
No new event (annotations use `board.items.changed`), no new setting.

## UI

- **Board items**: a click selects (ring, toolbar and resize corner stay, which also helps on touch); Delete or
  Backspace asks to delete it; right-click opens the item menu (owner; guests and time travel get the browser's
  menu). The keys, menu and dialog are off when items are not on the canvas (work pages, compare mode).
- **Annotate**: the top bar button (owner, base board), the board menu's *Annotate* (D) entry, the floating
  toolbar of decision 3, marks drawn as their own nodes (transparent on the minimap).
- **Setup → Local environment** (a new section between Sign-ins and Explore budget): Docker's state with
  copyable install or start commands and links; what the repo has; Start / Stop / Seed (Stop and Seed ask first)
  with the running action, the last output and the compose services; logs; *Use for captures*; *Set up with AI*.
  Seed is off with the reason (`seedProblem`) when it could reach a database that is not the local stack.
- **Setup → Sign-ins**: *Auto-seed with AI* (when there are signed-in roles). A confirm lists each role and its
  email; then the task's progress with links to the task and its T3 thread, and "Seeded 3 accounts: …" once they
  arrive. Off with the reason when blocked or while a seed task is open. The `seed` kind has a label and icon in
  the task lists.
- **`vibeboard doctor`** checks Docker (a warning, never a failure: only local environments need it).

## Safety model

- Every new route is owner-only (the router's default); guests only read board items, annotations included, which
  carry no author or path. `submit_accounts` needs the seed task's own worktree; the tasks HTTP route does not
  accept the `seed` kind or the `worktree` flag.
- Destructive actions ask first and the server wants `confirm: true`: Clear all annotations, Stop and Seed the local
  environment, Auto-seed. Item and annotation deletes ask in the UI (DELETE is a soft delete, as in Part C).
- Annotations take no HTML or CSS: points are finite numbers bounded to the box, a known shape, a stroke width in
  range, an ink colour from the palette.
- Local env commands come from the owner's config or detection and run in the project root, never with values from
  the client; output is redacted (the env's values) and capped; one action per project at a time; Stop keeps
  volumes. Captures get only the config's `localEnv.env`, never an example file's values.
- Seeds only touch this machine (decisions 8 and 13). Passwords are generated by the daemon, kept in 0600 files
  outside the repo, never shown in the UI, never in prompts, tool calls, answers, errors or logs (role ids and
  emails only).
- No git config changes, no `--no-gpg-sign`.

## What was built, per stream

- **D1 Item delete** (`web/src/board/items.css`, `BoardItems.tsx`, `itemsStore.ts`, new `itemActions.ts`,
  `BoardPage.tsx`): the `overflow: hidden` rule is gone (images get rounded corners with `border-radius: inherit`, the
  sticky's text clips itself), and an invisible strip bridges the gap to the toolbar. Selection, keys, the item
  menu and `BoardItemsHost` (with `shown`). The items store keeps the newest applied fetch per board (an older answer
  lands only when a newer fetch failed) and keeps deleted ids out. Tests: `test/unit/web/item-actions.test.ts`, a
  delete route case in `test/unit/board/items.test.ts`.
- **D2 Annotations** (`src/board/items.ts`, `src/shared/types.ts`, `src/core/schema.sql`, `src/core/db.ts` v9,
  `web/src/api/client.ts`, new `web/src/board/annotations.ts` (pure geometry: simplify, box, shift constraints,
  stroke at zoom, SVG paths), new `Annotate.tsx` + `annotate.css`, `layout.ts`, `nodes.tsx`, `Canvas.tsx`,
  `BoardPage.tsx`, `menus.ts`, `BoardMenu.tsx`): validation, clear-annotations, the mode, toolbar, layer and nodes,
  undo history per board, touch pinch cancel, the `layers` guard. Tests: `test/unit/board/annotations.test.ts`,
  `test/unit/web/annotations.test.ts`, `test/unit/web/menus.test.ts`, `test/unit/board/items.test.ts`.
- **D3 Local environment** (new `src/localenv/` (index, service, routes, docker, detect, config, run),
  `src/shared/localenv.ts`, `src/tasks/prompts/localenv.md`, `src/shared/config.ts`, `src/board/config-file.ts`,
  `src/core/context.ts`, `src/daemon/main.ts`, `src/runner/execute.ts`, `src/tasks/launch.ts`,
  `src/cli/commands/doctor.ts`, new `web/src/setup/LocalEnvCard.tsx` + `localenv.css`, `SetupPage.tsx`,
  `web/src/router.ts`, `client.ts`). Tests: `test/unit/localenv/{docker,detect,routes}.test.ts`, a worktree case
  in `test/unit/tasks/launch-pages.test.ts`.
- **D4 Auto-seed with AI** (new `src/setup/seed.ts`, `src/shared/seed.ts`, `src/tasks/prompts/seed.md`;
  `src/shared/types.ts`, `src/setup/index.ts`, `src/tasks/{launch,vars,mcp,prompt-meta}.ts`, new
  `web/src/setup/SeedWithAI.tsx`, `SetupPage.tsx`, `client.ts`, `web/src/pages/common.tsx`,
  `web/src/task/TaskReview.tsx`). Tests: `test/unit/setup/seed.test.ts`.
- **Integration**: both typechecks clean; migrations 1–9 with `SCHEMA_VERSION` 9 and `schema.sql` in step; one
  task kind and one prompt added (`seed`); `submit_accounts` the only new MCP tool; the shared files' edits checked
  side by side (none lost). One cross-stream fix: `LocalEnvSummary.seedTarget` → `SeedLocalEnv.targetProblem` →
  `seedBlocked`, so Auto-seed on production data follows the local env's Seed rule (decision 13), with a test case.

## What is left

- **Seen in a browser**: none of it. Needs a pass after `npm run build` and a daemon restart: the item toolbar on
  images and stickies, selection and keys, the item menu; drawing, shapes, undo, Clear all, touch pinch; the Local
  environment card against a real Docker; the Auto-seed flow end to end with T3.
- **The full test suite** was not run in this pass (only the streams' own files and `test/unit/core/db.test.ts`).
- **Annotations**: no warning before a stroke too large to save (the toast says so after); the Annotate button
  appears one render after the layer mounts; no tests for the React parts (touch cancel, layers guard).
- **Item store**: the fetch-ordering logic has no unit test (it calls the api module directly).
- **Local env**: `localenv.md` is not in `PROMPT_NAMES` / `PROMPT_META`, so it cannot be overridden per project in
  the prompts editor. A hand-written `localEnv.up` is not checked for a foreground compose. The database-variable
  heuristic leans toward refusing (a remote non-production `*_URL` refuses the seed). Seeding now needs
  `localEnv.env` even for projects whose seed only reads the app's own `.env`.
- **Auto-seed**: not reading seed.env is enforced by the prompt only. seed.env is removed lazily (status check or
  next start), not when the task closes. Any local MCP client may name the seed worktree as its cwd (the local MCP
  trust model). seed.env does not carry `localEnv.env`, so the agent finds the local database URL in the config
  itself.
- **Keys**: if a board item is selected and an annotation is selected too (an item clicked before entering annotate
  mode), Backspace goes to whichever shortcut was registered first; a press on the mark clears the item selection,
  so this only happens when the selection was kept from before.

## How to try

From the worktree:

1. `npx tsc -p tsconfig.json --noEmit` and `npx tsc -p web/tsconfig.json --noEmit`.
2. `node --test test/unit/web/item-actions.test.ts test/unit/board/items.test.ts test/unit/board/annotations.test.ts
   test/unit/web/annotations.test.ts test/unit/web/menus.test.ts test/unit/localenv/*.test.ts
   test/unit/tasks/launch-pages.test.ts test/unit/setup/seed.test.ts test/unit/core/db.test.ts`.
3. In the app (a dev daemon, not the owner's), as the owner:
   - Hover an image: trash, confirm, gone (also in a second tab and a guest view). Click a sticky, Backspace,
     confirm. Right-click an item: Edit / Open full size / Delete. On a work page, Backspace does nothing.
   - Press D on the base board; draw with each tool, Shift for circles, squares and 45°; ⌘Z; Select + Backspace;
     Clear all. On a work page there is no Annotate button and D does nothing. A guest sees the marks and cannot
     change them.
   - Setup → Local environment on a project with a `compose.yaml`: Docker's state, Start (a double click runs one
     `docker compose up -d`, the second is busy), Stop asks first. Seed stays off until `localEnv.env` has e.g.
     `"DATABASE_URL": "postgres://postgres:postgres@localhost:54329/app"`. *Set up with AI* in root task mode still
     gets a worktree.
   - Setup → Sign-ins with signed-in roles: *Auto-seed with AI*, confirm; `<home>/projects/<id>/seed.env` exists
     (0600); a second click while the task is open says to apply or discard it; `submit_accounts` from the task's
     worktree saves the sign-ins; discard the task and reopen the page: seed.env is gone. With production data on
     and no local `localEnv.env`, the button is off with the reason.
4. `vibeboard doctor` lists Docker.
