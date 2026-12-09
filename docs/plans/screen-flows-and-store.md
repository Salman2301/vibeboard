# A flow for every screen, roles as variants, and flows kept outside the repo (Part E)

Status: agreed (design review, 2026-11-02), not built. Decisions first, then the data model, the build phases and
what is left for later. Follows Part D (docs/plans/local-env-and-annotations.md).

## Problem

- Explore writes one flow per *journey* (sign in → home → settings → profile, a shot at each). A screen's "flow" is
  whatever journey happened to pass through it: opening Settings replays a journey cut at Settings, a broken Profile
  step marks the whole lane failing, and the owner cannot see *how* a screen is reached without reading the spec.
- Roles are baked into screen ids (`owner-dashboard`, `member-dashboard`) by role-named flows, so the same screen
  shows up as several unrelated cards, and "Member can no longer open Billing" is invisible.
- Flows, helpers and `vibeboard.config.json` must live in the app's repo. A user trying vibeboard on a repo gets a
  dirty `git status`. The existing flow store (`~/.vibeboard/projects/<id>/flows`, `src/runner/flowstore.ts`) is
  per app via `apps.json`, still needs the repo's config, has no UI, and has no git: tasks write straight into it, so
  there are no proposed lanes and discard cannot undo.
- Editing a flow never marks its screen stale (`inputsKey`, `src/board/git.ts:410`, hashes app inputs only).

## Decisions

### Screens and their flows

1. **One flow per target screen.** A flow's *target* is its last screenshot. Example: `settings.spec.ts` signs in,
   opens the menu, clicks Settings, shoots `settings`. It may shoot screens it passes through, but those shots are
   never versions (see 3).
2. **Journey flows keep working; nothing is forced.** For a journey flow a screen's steps are "the steps up to its
   screenshot" (the same cut Open makes today). A lane action **Split into per-screen flows** starts an agent task
   that rewrites it; the owner applies it like any task. The explore and new-flow prompts
   (`src/tasks/prompts/explore.md`, `new-flow.md`) change from "one flow per journey" to "one flow per target screen".
3. **Ownership: the target wins.** A screen is owned by the flow that targets it; when several do, the earliest
   registered wins and the others are flagged *duplicate target*. Only a screen no flow targets is owned by the
   earliest-registered flow passing through it. Shots from non-owning flows are not stored as versions: they only
   prove the path works and feed the step links (4). When a target flow appears for a screen a journey flow owned,
   ownership moves and the screen keeps its history.
4. **The screen card shows its flow as a step list**, derived from the flow file: *Sign in as Admin → open menu →
   click "Settings" → 📸 settings*, with a *View source* toggle. A step that lands on a screen on the board (a
   pass-through shot, or a URL/route match) links to that card. Board arrows (edges) come from these links
   (Home → Settings because the Settings flow passes Home).
5. **Flows are capture scripts**, run only by vibeboard: plain Playwright specs or Maestro YAML with minimal
   assertions, not a standalone e2e suite. File layout: `<flowsDir>/<screen-id>.spec.ts` / `.yaml`.
6. **Staleness is per screen**: the app's inputs key plus the hash of the screen's own flow file and the subflows
   and helpers it uses (sign-in, `launch.yaml`), in whichever repo they live. Editing `settings.spec.ts` stales only
   Settings; editing the shared sign-in stales every flow using it.
7. **Open runs the screen's flow to the end and holds it** (`src/runner/open.ts`). A changed screen offers
   **Open after** (default: the checkout that changed it, a task worktree or branch) and **Open before** (the
   base). A stale screen opens on the current checkout. Old versions cannot be opened.

### Roles as variants

8. **Roles are a variant axis of a screen, like devices.** A flow is written once and run once per role: vibeboard
   sets `VIBEBOARD_ROLE`, the flow calls `signIn(page, role)` (public skips it). Shots carry a `role`; versions are
   numbered per (role, device).
9. **Roles × devices: primary device gets every role, other devices only the primary role.** Settings with
   {Admin, Member} on {desktop, tablet, mobile} = 4 shots. The card has a role switcher next to the device switcher;
   pairs not captured are greyed out. Each screen has a **primary role** (the one the flow was written with,
   changeable), shown by default and used by Open. Designed so a per-screen full matrix can come later.
10. **Explore proposes the roles, the owner edits them** (role ticks on the card). A role that cannot reach the
    target still gets a shot, labelled **no access**: a real, comparable variant, flagged when it changes (a Member
    who suddenly *can* open Admin Billing). Explore puts `expectAccess()` right before the target shot; failing
    before it is "flow broke", failing at it is "no access".
11. **Sign-in is shared.** Playwright: the helper gains `signIn(page, role)`; the first call per role in a run signs
    in through the UI and saves `storageState` to `<runDir>/auth/<role>.json`, later flows start from it. Maestro:
    one `signin-<role>.yaml` subflow per role (full login each time). The step list shows it as one step,
    *Sign in as <Role>*, linked to the sign-in screen. Explore reuses the repo's own auth fixtures when it has them.
12. **Old role-prefixed screens merge on request.** The board suggests **Merge as role variants** for screens whose
    ids differ only by a role prefix and share a route: one screen `dashboard` with Owner and Member variants, each
    keeping its version history and comments; old ids become `screens.aliases`. A task replaces the role flows with
    one role-parameterised flow.
    **How it is built (phase 2).** A variant is stored under one key in the existing device column
    (`shots.device`, comments' device): `<device>` for the flow's own *base* role, `<device>@<role>` for another
    (`@member` = the primary device as member; `src/shared/variants.ts`). Versions, current shots, candidates,
    staleness and comments are already per device, so they become per variant with no new plumbing. A flow that
    signs in as exactly one role is variant-capable: to run it as role R, vibeboard passes R's credentials under
    the flow's own `<BASE>_EMAIL` / `<BASE>_PASSWORD` names plus `VIBEBOARD_ROLE=R`, so existing flows need no
    edit. Ticks: the owner's (`screens.roles`), else the flow's `vibeboard-roles:` header, else the base role.
    *No access*: the helper's `expectAccess()` fired, or (flows without it) the role's run failed while the
    primary run passed; the failure screenshot is stored with `access = 'none'`. Variant failures never mark
    the flow failing.
13. Smaller rules: a comment pins to one (role, device) variant and the task prompt names the role; the explore
    budget counts screens, not variants; the frontier dedupes by route (role becomes a variant hint, not part of
    the key).

### Where flows live

14. **One setting per project: "In this repo" or "In vibeboard only".** Add project asks once; the default comes
    from detection: the repo has Playwright/Maestro tests or a `vibeboard.config.json` → in repo, else vibeboard
    only.
15. **Store mode writes nothing to the app repo.** `vibeboard.config.json`, the helpers (`shot.ts`,
    `launch.yaml`, sign-in), any Playwright config vibeboard adds, and the flows all live in
    `~/.vibeboard/projects/<id>/flows`. Config paths (`inputs`, `envFiles`, services' `cwd`) stay relative to the app
    checkout. `apps.json` and the per-app merge (`readStoreApps` / `mergeStoreApps`) go away.
16. **The store is a private git repo** (never pushed). A task gets a store worktree beside its app worktree;
    apply merges both, discard drops both, and store flows show as proposed lanes like repo flows. Shots record the
    store commit next to the app tree.
17. **Store branches mirror app branches lazily.** A capture of app branch `X` uses store branch `X` when it exists,
    else the store's base branch. A store branch is created only when a task applies flow changes to a non-base
    target. When vibeboard sees app branch `X` merged into base, it merges store `X` into store base and deletes it;
    a conflict opens a task instead of blocking.
18. **Switching mode copies, never deletes.** Repo → vibeboard: the base branch's vibeboard files become the store's
    first commit; the repo is left alone and the board says which N files can now be deleted. Vibeboard → repo: the
    store's files are written into the main checkout as uncommitted changes. Flow ids drop the `vibeboard-store/`
    prefix so an id is the same path in both modes and history, comments and versions carry over.
19. Store flows need no `package.json`: they already run with vibeboard's own Playwright when needed and resolve
    imports from the app checkout's `node_modules` (`src/runner/playwright.ts`).

### How store mode is built (phase 3)

- **Two checkouts per run.** The *app checkout* runs the app (dev servers, bundler, Playwright install,
  `node_modules`); the *flows checkout* holds `vibeboard.config.json`, the helpers and the flow files. In repo mode
  they are the same folder, as before. Every place that turns a flow id into a file asks for the flows checkout
  (`FlowHomeService.flowsCheckout`), never `join(appCheckout, id)`. `RunnerContext.checkout` stays the flows
  checkout and gains `appCheckout` for tooling.
- **Which flows checkout.** Store mode: the main checkout reads the store root (`<home>/projects/<id>/flows`);
  a task reads its own store worktree (`<home>/projects/<id>/store-tasks/<taskId>`, branch `vibeboard/task-<n>`,
  forked from the store branch mirroring the task's target branch, else the store base); an explore or work page
  reads a detached store worktree (`<home>/projects/<id>/store-pages/<pageId>`) at the mirror of its branch, else
  the store base. A warm checkout copies only the app.
- **The store root is always committed.** vibeboard is its only writer outside tasks: config writes, code-panel
  saves and mode switches commit at once (author `vibeboard`), so merges into it never meet local edits. The store
  root keeps the store base branch checked out; captures of another app branch read that branch's mirror
  through a page-style worktree when it exists.
- **Config** in store mode is `<store root>/vibeboard.config.json`, one per project as today (only the main
  config is read); its `flowsDir` is relative to the store root, `inputs`, `envFiles` and services' `cwd` to the
  app checkout.
- **Tasks.** vibeboard creates the store worktree when a store-mode task is launched (`tasks.store_path`,
  `store_branch`, `store_fork`) and removes it with the app worktree. A turn that changed only store files is not
  "no changes". Prompts give agents the absolute flows folder in their store worktree; `add_flow` and capture
  accept paths there.
- **Apply.** Before anything lands, the store merge is checked with `git merge-tree`; a conflict refuses the apply
  like an app conflict. Then the app lands as today and the task's store branch is committed and merged into the
  store mirror of the target branch (created lazily from the store base). PR tasks merge into the mirror of the PR
  branch; it reaches the store base when the PR merges.
- **Merge-on-merge.** On a commit to the app's base branch and when a PR is seen merged, every store branch
  whose app branch is now an ancestor of base (or whose PR merged) is merged into the store base and deleted; a
  conflict leaves the branch and opens a `fix-flow`-style task instead.
- **Staleness.** Shots record the flows checkout's tree (`shots.store_tree`); a store-mode screen is stale when
  its owner flow's path or deps changed between that tree and the store's current one.
- **Code panel.** Flow files of a store-mode project are read and saved through the flows checkout (`home=store`
  on the code routes); saves into the store root commit at once.
- **Legacy store.** `apps.json`, `app.flowStore` and the `vibeboard-store/` prefix are removed (no project used
  them); a leftover `apps.json` is ignored with a config note.

## Data model (migration v11 for phase 1; phases 2 and 3 add their own)

- `flows` (built in phase 1): `target_screen TEXT` (the screen of its last screenshot), `duplicate_of TEXT`,
  `steps TEXT` (`FlowStep[]` JSON read at discovery), `deps TEXT` (repo-relative subflows and imported helpers). Per-screen
  staleness treats the owner flow's path and deps as watch paths (a git tree diff), so no hash is stored.
- `TaskKind` gains `split-flow` (phase 1).
- Phase 2 (v12): `screens.roles TEXT` (ticks; NULL = follow the flow), `screens.primary_role TEXT`,
  `flows.variant_roles TEXT`, `shots.access TEXT` (`none`), `tasks.plan TEXT` (merge-roles). Variants use the
  existing `shots.device` key (`<device>@<role>`), so the version index is unchanged.
- Phase 3 (v13): `projects.flow_home TEXT NOT NULL DEFAULT 'repo'` (`repo` | `store`), `tasks.store_path`,
  `tasks.store_branch`, `tasks.store_fork`, `shots.store_tree`.
- Arrows from step links are stored like arrows between screenshots (no `edges.source` column).

## Build phases

1. **Per-screen flows**: target/ownership rules, step-list parsing (Playwright + Maestro), step list and source on
   the card, edges from steps, per-screen staleness, Open to end with before/after, Split task, prompt changes.
2. **Role variants**: `VIBEBOARD_ROLE` runs, `signIn` with cached `storageState`, `expectAccess` and *no access*
   shots, role switcher and ticks, versions per role×device, comments per variant, Merge as role variants.
3. **Store mode**: store git repo and worktrees, config/helpers/flows out of the repo, Add project choice with
   detection, branch mirroring and merge-on-merge, mode switching, drop `apps.json` and the id prefix.

## Later

- **Record from here**: after Open reaches a screen, record the owner's clicks and save them as a new flow.
- Opening old versions (temporary worktree at the shot's head and store commit).
- A per-screen full role × device matrix.
