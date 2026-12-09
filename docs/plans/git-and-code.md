# Git and code, first class

Status: built (A1–A5, B1–B4). Decisions and API first, then the step-by-step plan; what is left is at the end.

## Problem

The board already reads git: the state of a checkout (`src/board/git.ts`), a page's commit graph, its
changed files and diffs (`src/pages/gitpanel.ts`, `web/src/board/GitPanels.tsx`), and per-element React
components and sources in the element maps (`src/runner/shot-runtime.mjs`). But the owner still needs a
terminal and an editor for everyday work:

- The Git tab shows the working tree, but nothing can be staged, discarded, committed or stashed; there
  is no branch switcher, no worktree list, nothing about submodules.
- The file explorer reads the page's head from git: the main checkout's uncommitted edits are not in it,
  and nothing can be edited.
- An element's component chain stops at 5 owners (3 shown), its source is one approximate `file:line`
  for the element only, React 19 lines are generated-code positions, and an element rendered by a
  library component has no source at all.
- A comment can point at an element, never at "the StatCard component", so an agent has to guess
  which component and file a reviewer meant.
- App inputs inside a git submodule are invisible to the inputs key: a submodule commit change is not a
  change (verified: `diff-tree … -- ':(glob)libs/ui/**'` never lists the gitlink `libs/ui`), so a
  recapture after a submodule bump is filed as *flaky* and dropped, and edits inside a submodule are
  never seen at all (`status --ignore-submodules=dirty`).

## Decisions

1. **Explicit owner actions may write to the owner's checkouts.** DESIGN principle 4 ("never touch the
   user's index, working tree or branches *unasked*") stays: vibeboard itself still only writes plumbing
   on `refs/vibeboard/*`. A click by the owner in the Git panel or the code editor *is* asking, so those
   actions run real porcelain (`add`, `restore`, `apply --cached`, `commit`, `stash`, `switch`,
   `worktree add/remove`, `submodule update`) in that checkout, exactly as the owner would in a terminal.
   Never `--force` unless the owner ticked it, never `reset --hard`, `clean`, `--no-verify` or
   `--no-gpg-sign`, never a git config write.
2. **Writable checkouts: the main checkout and the owner's own worktrees.** Every page resolves to one
   checkout (`workTree()`): the base page is the main checkout; a *worktree page* (new, decision 7) is
   the owner's worktree; a work page is its live task's worktree; an environment page is vibeboard's
   detached page worktree. Only the first two are writable. Task worktrees belong to the agent (reply on
   the task, apply its try) and page worktrees are reset by vibeboard: both are read-only in the panel
   and the editor, with the reason shown.
3. **Owner only, enforced on the server.** Every new route keeps the router's default `access: "owner"`
   (pinned by an access-table test and a real `checkAccess` guest test). Guests never get code, diffs,
   paths, components or git actions: maps, comment targets and SSE events are scrubbed through
   allow-lists (the spread-based `guestMap`/`guestTarget` leak any new field; the SSE `commentForGuest`
   already leaks `target.component`/`source` today and is fixed first). Mutations are POST/PUT/DELETE
   (CSRF-checked); nothing writes on a GET. An unlocked remote owner session counts as the owner.
4. **Destructive actions are confirmed twice.** The UI asks with a `ConfirmDialog` (danger), and the
   request must carry `confirm: true`: discard (files or hunks), stash drop, worktree remove (and its
   force), amend of a pushed commit. A discard first snapshots the working tree to
   `refs/vibeboard/discards/<n>` (plumbing, as stashes of task worktrees already do), so the toast can
   offer **Undo** for 14 days; the newest 20 are kept.
5. **Git runs like the owner's own git for writes.** Reads keep `runGit` (`LC_ALL=C`, optional locks
   off). Owner actions run through `userGit()`: the daemon's environment minus `GIT_DIR` & co.,
   `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true` (never wait on an editor), no locale override, so hooks
   and signing see what a terminal sees. Commits use `git commit -F -` with nothing added: hooks run,
   `commit.gpgsign` (including SSH or GPG signing through an agent) and every other config apply. Long timeouts
   (10 min for commit, push and submodule update: hooks, a signing prompt or a fetch can take that
   long). One action at a time per checkout.
6. **git's own failures are results, not errors.** When git runs and refuses (a failing pre-commit
   hook, a signing failure, a stash that conflicts, a switch that would overwrite edits), the action
   answers 200 with `{ ok: false, exitCode, output }` and the fresh status; the panel shows the output
   (hooks' stdout and stderr, capped at 64 KB). `HttpError` stays for bad requests (invalid path,
   read-only checkout, stale hunk, unconfirmed destructive action).
7. **Worktree pages: a board for the owner's worktree.** "Open its board" on a worktree creates an
   explore page bound to that path (`pages.worktree = 1`, `checkout = <path>`). It is captured *as it
   is*, uncommitted edits included: the runner never moves, resets or deletes it (`preparePage` returns
   the path; `ensurePageWorktree` additionally refuses any path outside vibeboard's pages dir). Removing
   the worktree archives its page. T3 task worktrees keep working as today and are labelled in every
   list (*Task #12*, *T3 thread*, *vibeboard page*, *main checkout*, *your worktree*).
8. **Stash is the real `git stash`, addressed by sha.** `refs/stash` is shared by every worktree of the
   repo, so entries are listed with the branch they were made on, and apply/pop/drop name the entry's
   sha: the daemon re-resolves `stash@{n}` right before acting and answers 409 `stash_moved` when the
   list shifted. vibeboard's own task-worktree stashes (`refs/vibeboard/pages/<page>/stash/<n>`) stay
   as they are, in the work page's Git menu.
9. **Pushing is separate, explicit and off by default.** A commit never pushes. A Push button exists
   only with the new setting `git.boardPush` (default **off**) and never when `git.pushPolicy` is
   `never`; with `ask` it confirms first. Never a force push. `applyMode`/`pushPolicy` keep governing
   Apply exactly as today.
10. **Submodule commits are inputs.** A gitlink counts as an input of an app when one of the app's
    include globs reaches inside it (`libs/ui/**`, `**/*.tsx`): its commit is folded into the inputs
    key, both for the working tree and at a commit, so a bump is a change (stale, then a new version,
    never flaky). Dirty content inside such a submodule folds in its own working-tree hash and marks
    the state dirty. The same "reaches inside" rule is used by `affectedScreens`, `staleBecause` and
    watch globs. Repos without submodules keep byte-identical keys (no mass staleness).
11. **One code viewer, CodeMirror 6, loaded on demand.** Syntax highlighting, line numbers, search,
    undo history, IME and virtualized rendering of 512 KB files are what CodeMirror 6 does; a
    textarea-over-highlight editor misaligns carets and IME and has no search or history; Monaco is
    > 1 MB with workers. New dependencies: `@codemirror/{state,view,commands,language,search,
    lang-javascript,lang-css,lang-json,lang-html,lang-markdown}` and `@lezer/highlight` (MIT, by the
    CodeMirror author). The board loads it with `import()` only when an owner opens the viewer: guests
    and normal board loads never download it. Measured (vite build): the editor core chunk is 326 KB
    (106 KB gzip), and each language mode is its own chunk (JavaScript/TypeScript 93 KB, 37 KB gzip), so
    opening a .tsx file costs about 143 KB gzip once; the main bundle is unchanged by the editor.
12. **Saving is compare-and-swap, inside the checkout only.** A file is read with the sha-256 of its
    bytes; a save sends that `base` and gets 409 `file_changed` (with the new hash) when the file moved
    on disk: the viewer offers Reload, Overwrite or Compare. Paths go through `safePath` plus a realpath
    check of the parent directory; symlinks, `.git`, binary and truncated files are refused; writes are
    temp file + rename with the file's mode kept. `base: null` creates a new file (must not exist).
13. **A save re-captures just what it touches.** The save answers the screens the file affects
    (`scopeFor`: the screens whose element maps name the file, else its route or flow, else every
    screen of the app as "app-wide"). The board marks them stale as it does today and offers *Recapture
    N screens* (capture by screen), or does it on its own with the new setting `git.recaptureOnSave`
    (default off). New shots arrive as a normal new version (before/after in the version viewer); on a
    worktree page as page shots. The saved edit is then in the Git panel's working tree, ready to stage.
14. **Element maps record a component table.** Maps stay `v: 2` and gain optional fields: `components`
    (one row per React component *instance*: name, owner, enclosing parent, `at` = where it renders its
    JSX, `usedAt` = where its owner renders it, `lib` for node_modules), `react: { dev, version }`, and
    per element `c` (innermost owner instance) and `p` (nearest enclosing instance). The full owner
    chain has no cap (instances ≤ 3,000 per map). Legacy `component: string[]` and `source` stay filled
    so old readers and old maps keep working. React 18 uses `_debugSource` (exact); React 19 reads
    `_debugStack`/owner stacks and maps generated positions back through the dev server's source maps
    (Vite inline maps, `.map` files) within a time budget; what cannot be mapped is stored `approx` and
    refined when opened (the definition of `Name` near the line). Production builds have no owner
    chain or source: the map says so (`react.dev = false`) and the UI says so.
15. **A comment can be about a component.** The element target gains `about: ComponentTarget` (name,
    source, owner chain with sources, instances on the shot), built by the server from the stored map,
    owner only (a guest's request carrying one is refused). It lives in the existing `target` JSON: no
    migration. It reaches the task through new prompt variables `component.*` and the `comment` prompt,
    and through `get_comment` for agents.

### Smaller decisions (made while planning)

- **Page-scoped routes.** Board actions name the page; the daemon resolves its checkout (the client
  never sends a checkout path). Repo-wide reads the CLI needs (`worktrees`) are project-level.
- **Hunks are named by content.** A diff answers hunks with an id (sha-1 of header + body). Stage,
  unstage and discard re-diff, find the hunk by id (409 `diff_changed` when it is gone) and apply just
  it (`git apply --cached`, `--cached --reverse`, `--reverse`). Renamed, binary and submodule entries
  are file-level only. Line-level staging is left for later.
- **Ignore is an append.** "Ignore" on an untracked file appends an anchored pattern (`/path`, or the
  folder `/dir/`, or `*.ext`) to the root `.gitignore` (created when missing); "Ignore here only" writes
  `.git/info/exclude` instead.
- **The commit message suggestion is deterministic.** `suggestCommitMessage` (pure, server) builds a
  subject from the screens and files staged ("Update checkout and cart screens"), follows the repo's
  conventional-commit style when its recent subjects use one, and lists screens and files in the body.
  No LLM. Amend prefills HEAD's message.
- **Conflicts are resolved in the app (changed in Part E, `core-flow-redesign.md` decisions 25 to 29).** Conflicted
  files get their own group, open in the code viewer, and *Mark resolved* (`git add`). A merge, rebase,
  cherry-pick or revert in progress is a banner pinned under the Git header with the step, the conflicts left,
  *Continue* (off while a file is conflicted), *Skip*, *Abort* (asks first) and *Fix with AI*; these were
  "abort and continue stay in the terminal" before. A conflicted row offers *Keep <branch>* for each side
  (labels from `conflictSides`, because ours and theirs swap in a rebase), and the viewer marks each conflict
  block with *Keep ours / Keep theirs / Keep both*. A failed pull is classified and gets a recovery callout
  (stash, pull and reapply; rebase or merge after confirming; sign-in and network retries), and every
  file a git list shows opens in the viewer.
- **Branch switch carries edits.** `git switch <name>` (a remote-only branch: git's tracking DWIM), no
  `--force`/`--discard-changes`; git's refusal is shown. A branch checked out in another worktree says
  where. Switching the main checkout is what the board already follows (watcher: `branch`).
- **Busy checkouts.** Switch, stash, discard and submodule update are refused (409 `checkout_busy`)
  while a capture runs on that checkout (they would taint it); a save is allowed and the editor says the
  running capture will be marked tainted.
- **Worktree paths.** "New worktree" defaults to `<repo parent>/<repo name>-<branch slug>`; the path
  must not exist (or be an empty folder) and must not be inside the checkout. Remove refuses the main
  checkout, vibeboard page worktrees (archive the page), live task worktrees (apply or discard the
  task), T3 threads' worktrees (remove them in T3) and locked worktrees; dirty needs *force*. Dev
  servers on the path are stopped first.
- **Submodule update is explicit.** *Init & update* runs `git submodule update --init [--recursive] --
  <path>`; *Update to recorded commit* confirms when the submodule's HEAD differs (its commits stay in
  its reflog). The watcher also polls the HEADs of submodules that are inputs (every 10 s).
- **MCP tools for agents, same rules.** `git_status`, `git_diff`, `git_stage`, `git_commit`,
  `git_stash` act only on the caller's own checkout (its task's worktree, else the checkout around its
  cwd); there is no discard or force tool; commit never pushes, refuses to amend a pushed commit, and
  says "only when the user explicitly asks"; stash apply/pop/drop by sha. vibeboard's MCP install
  auto-approves its tools, so the rules are in code, not only in descriptions.
- **CLI only where it adds something.** `vibeboard git status` (files grouped, the screens they make
  stale), `vibeboard git worktrees` (labelled: tasks, pages, T3, yours), `vibeboard git submodules`
  (recorded vs checked out, dirty, which apps they feed). Staging and committing stay plain git.
- **Code viewer is a layer of the board**, opened with `?code=<path>&line=<n>` (plus an in-memory
  breadcrumb of the component chain), from the Files panel, a diff line, a component, the inspector's
  *Code* action or Alt-click on an element. Without a source in the map it searches the checkout for
  the component's definition (`git grep`), and says so.
- **The components panel is in the version viewer's inspector** (tab *Components* next to the
  element): the screen's component tree (instances, owners), the selected element's chain highlighted,
  source and line per component. Selecting a component outlines all of its elements on the shot (that
  instance, or every instance of the type).

## API

All routes are owner-only (`access` default). `:page` is a page ref (`explore:main`, an id…).

```
GET    /api/p/:project/pages/:page/git/status            WorkingStatus
GET    /api/p/:project/pages/:page/git/diff?path&side    WorkingDiff (side: staged | unstaged | untracked | conflicted)
POST   /api/p/:project/pages/:page/git/stage             { paths[] | all }                 → GitActionResult
POST   /api/p/:project/pages/:page/git/unstage           { paths[] | all }
POST   /api/p/:project/pages/:page/git/discard           { paths[], confirm }              (snapshot, undo ref)
POST   /api/p/:project/pages/:page/git/undo-discard      { ref, paths[] }
POST   /api/p/:project/pages/:page/git/hunk              { path, side, hunk, action: stage|unstage|discard, confirm? }
POST   /api/p/:project/pages/:page/git/ignore            { path, pattern: file|folder|extension, local? }
GET    /api/p/:project/pages/:page/git/commit-message    { subject, body }  (suggestion; ?amend)
POST   /api/p/:project/pages/:page/git/commit            { message, amend?, confirm? }
POST   /api/p/:project/pages/:page/git/push              { confirm? }        (git.boardPush, pushPolicy)
GET    /api/p/:project/pages/:page/git/stashes           StashEntry[] (files, screens)
POST   /api/p/:project/pages/:page/git/stashes           { message?, untracked? }
POST   /api/p/:project/pages/:page/git/stashes/:sha/:action   apply | pop | drop { confirm? }
GET    /api/p/:project/pages/:page/git/branches          BranchList (local, remote, upstream, ahead/behind, worktree)
POST   /api/p/:project/pages/:page/git/switch            { branch }
POST   /api/p/:project/pages/:page/git/branches          { name, from?, switch? }
GET    /api/p/:project/git/worktrees                     WorktreeEntry[] (kind, label, task, page, dirty, ahead/behind)
POST   /api/p/:project/git/worktrees                     { path?, branch, create? from? }  → { worktree, page? }
POST   /api/p/:project/git/worktrees/board               { path }  → the worktree page (created or found)
POST   /api/p/:project/git/worktrees/remove              { path, force?, confirm }
GET    /api/p/:project/pages/:page/git/submodules        SubmoduleEntry[]
POST   /api/p/:project/pages/:page/git/submodules/update { paths[] | all, init?, recursive?, confirm? }
GET    /api/p/:project/pages/:page/code?path             CodeFile { path, content, hash, size, binary, truncated, writable, reason, language }
PUT    /api/p/:project/pages/:page/code                  { path, content, base: hash|null, force? } → CodeSaved { hash, screens, precision, runIds? }
                                                         (409 file_changed answers `details: { hash }`, the hash now, null when gone)
GET    /api/p/:project/pages/:page/code/find?name        CodeHit[] (definitions of a component)
GET    /api/p/:project/pages/:page/code/locate?path&line&name&approx   { path, line, exact } (a map site refined for opening)
```

`GitActionResult = { ok, exitCode, output, status: WorkingStatus, undo?: { ref, paths } }`.
`WorkingStatus = { checkout: { kind, label, writable, reason }, branch, head, upstream, ahead, behind,
base, aheadBase, behindBase, operation, files: WorkingFile[], stashes, quality, affectedScreens,
boardPush }`, with `WorkingFile = { path, origPath, staged, unstaged, untracked, conflicted,
submodule?, screens }`.

MCP: `git_status`, `git_diff`, `git_stage`, `git_commit`, `git_stash`. CLI: `vibeboard git status |
worktrees | submodules [--json]`. Settings: `git.boardPush` (false), `git.recaptureOnSave` (false).
Prompt variables: `component.name`, `component.source`, `component.chain`, `component.instances`,
`component.only`, `component.description`, and `otherComments[].component`.

## UI

- **Git tab** (board sidebar, owner, a page): header with the checkout's label (*main checkout*, *your
  worktree*, *Task #12 · read-only*), a branch switcher (search, create, ahead/behind vs upstream and
  base), Fetch, and Push when allowed. Sections, collapsible: **Changes** (Conflicted, Staged, Unstaged,
  Untracked; per file: stage/unstage, discard, ignore, open, the screens it affects; an inline compact
  diff with per-hunk Stage / Unstage / Discard), the **commit box** (message with *Suggest*, *Amend*,
  Commit, hook output on failure), **Stashes** (create with message and "include untracked"; per entry:
  branch, files, screens, apply, pop, drop), **Worktrees** (labelled, dirty, open board, new, remove),
  **Submodules** (recorded vs checked out, dirty, uninitialized; init/update), then the commit graph as
  today. Read-only checkouts show the same lists without actions.
- **Code viewer**: full-screen layer; path breadcrumb and component breadcrumb, line numbers,
  highlighting, search, *Unsaved* dot, ⌘S / Ctrl+S, Reload/Overwrite/Compare on conflict, read-only
  badge with the reason, after a save a bar *3 screens use this file — Recapture* (or "recapturing…"
  with the setting on).
- **Version viewer inspector**: *Code* action (opens the innermost component's file at its line), tab
  **Components** (tree, chain of the picked element, source per component, highlight of its elements),
  *Comment on this component*. Production build: "This shot came from a production build: React keeps
  no components or sources there. Capture from a dev server to see them."
- **Comments**: the composer's target chip can switch from the element to one of its components
  ("About StatCard · 3 here"); the thread shows it. Guests see neither.
- **Settings → Git**: "Allow pushing from the board" and "Recapture after saving a file".

## Implementation plan

Nine steps, Part A first. Each is built, then reviewed independently for correctness and regressions
(and guest safety), then fixed; each ends with `npm run typecheck` and `npm test` green. Tests run on
temp repos only (`test/helpers`), with `commit.gpgsign=false` set inside those repos. The working tree
has the devices/capture change uncommitted: every step builds on it and keeps it.

### A1. Foundations

- `git-parse.ts`: porcelain v2 `branch.upstream`/`branch.ab`, the submodule field, unmerged entries;
  `worktree list` with `detached`/`locked`/`prunable`; stash list; `submodule status`; `for-each-ref`
  branches with upstream track and worktree path.
- `userGit()` beside `runGit` (decision 5); per-checkout action queue.
- `workTree(ctx, project, page)` → `{ path, kind: main | worktree | task | page, writable, reason,
  task }`; the base page resolves to the main checkout.
- `test/helpers/git.ts`: isolated git env, identity, `addWorktree`, `addSubmodule`, a signing key, a
  failing hook, `rejects(p, status, code)`; `createTempRepo` drops inherited `GIT_*`; `warm.test.ts`
  isolated from the global config (a signing agent made it fail).
- DESIGN.md principle 4 reworded (decision 1); the Settings copy that says "never touches your index".

### A2. Working tree and commit (server)

- `src/pages/gitwork.ts`: status (files, affected screens, operation, quality), diffs per side with
  hunks, stage/unstage (paths, all), hunk stage/unstage/discard, discard with snapshot and undo, ignore,
  commit/amend (hook output, signing untouched, pushed-amend confirm), suggestion, push (settings).
- `src/pages/gitwork-routes.ts`, client types and `api` entries; settings `git.boardPush`,
  `git.recaptureOnSave` (types, defaults, `LEAVES`).
- Tests (`test/unit/pages/gitwork.test.ts`): each action on a temp repo, hunks with several hunks and
  "\ No newline", stale hunk → 409, discard + undo (tracked, untracked, deleted), ignore patterns, a
  failing pre-commit hook's output, an SSH-signed commit with a temp key, amend, read-only task
  checkout → 409, unconfirmed discard → 400, the access table and a guest `checkAccess` 403.

### A3. Stash, branches, worktrees, submodules (server)

- Stash list/push/apply/pop/drop by sha (`stash_moved`), files and screens per entry (untracked part).
- Branches list/switch/create; ahead/behind vs upstream and base.
- Worktrees list (labels), add, remove (rules above), worktree pages (`pages.worktree`, migration,
  `PageInput.worktree`, `preparePage`/lens/staleness for an external checkout, `ensurePageWorktree`
  guard, archive on remove).
- Submodules: status, init/update; inputs key with gitlinks and dirty submodules (`reachesInside`,
  `coversPath` in `globs.ts`; `inputsKey`, `computeState`, cache key, `dirty`); `affectedScreens`,
  lens `staleBecause`, watcher watch hits and submodule HEAD polling; taint check includes inputs.
- Tests: stash moved, pop conflict keeps the entry, switch refusal output, worktree add/remove/force
  and every refusal, a worktree page never reset, submodule key moves on a submodule commit and on dirty
  content, unchanged keys without submodules, `inputsKeyAt` equals the clean working key.

### A4. MCP and CLI

- `src/pages/gitwork-mcp.ts` (or `board/git-mcp.ts`): the five tools on the caller's checkout
  (`callerCheckout` moved to a shared module), annotations, refusals.
- `vibeboard git status | worktrees | submodules` with `--json`.
- Tests: tool handlers on a temp repo (bad paths, amend pushed refused, stash by sha), CLI against a
  test server.

### A5. The Git panel (web)

- Pure helpers in `.ts` (tested in `test/unit/web`): diff parsing with hunks (moved out of
  `code.tsx`), status grouping, labels.
- `DiffTable` extracted (used by `UnifiedDiff`, `FileDiffView`, `CommitDiff` and the new hunk view).
- The sections of the UI above, `ConfirmDialog` for destructive actions, toasts with Undo, settings
  switches in Settings → Git.

### B1. Element maps: components and sources (runtime)

- `walkDom`: instance table (fibers and alternates merged), owner (`_debugOwner`) and enclosing
  (`return`) chains, `at`/`usedAt` per instance (React 18 `_debugSource`, React 19 `_debugStack`
  frames, RSC owners), `lib`, element `source` falling back up the chain, `react: {dev, version}`.
- Node side: source-map lookup for React 19 frames (Vite inline maps and `.map` URLs; time and count
  budget; `approx` when unmapped); `sourcePath` for `rsc://`, `about://React`, `webpack://`, chunk URLs.
- `sanitizeMap` keeps the table (`owner < i`, `parent < i`, caps); `mergeWalks` renumbers; `guestMap`
  becomes an allow-list; `sourcesOf` adds instance files for `scopeFor`. `CAPTURE_RUNTIME` unchanged.
- Tests (`shot-runtime.test.ts`, Chromium): a real React 19 dev fixture with a 7-level chain, `/@fs`
  paths, a library-rendered element, re-render without duplicates, `c` vs `p`; a production fixture;
  synthetic React 18 / RSC / webpack / UnknownOwner cases; `sanitizeMap` round-trip; guest scrub.

### B2. Code read and save (server)

- `src/pages/code.ts` + routes: read from the working tree (any checkout), CAS save in writable
  checkouts only, create, find component definitions (`git grep`), refine `approx` lines; after a save
  `scopeFor` screens, and `git.recaptureOnSave` → `runner.capture({ screenIds })`.
- Tests: CAS conflict, force, symlink and `..` refusals, `.git`, binary/truncated, read-only checkout,
  create, screens after save, auto recapture requested, guest 403.

### B3. Code viewer (web)

- `web/src/code/`: lazy CodeMirror module, theme from tokens, `languageOf`, `parseSource` (pure,
  tested), the viewer layer (`?code=`), save/conflict flows, ⌘S, recapture bar.
- Entry points: Files panel (browse reads the working tree for writable checkouts), diff line numbers,
  Git panel files, inspector *Code*, Alt-click in the element overlay, component sources.
- Dependencies added with pnpm; bundle size measured and written here.

### B4. Components panel and component comments

- Server: `ComponentTarget` (`target.about`), `checkTargetRef` with a component, `#targetFor` builds it
  (guests refused), `guestTarget` allow-list, SSE comment events through `commentForViewer`,
  `describeComponent`, `commentVars` + `prompt-meta.ts` + `comment.md`, `agentView`.
- Web: `chainOf`/`elementsOf` (pure, tested), the Components tab, highlights in `ElementOverlay`, the
  composer's component chip, the thread's component block.
- Tests: target build from a component-table map and a legacy map, guest refusal and scrub, SSE scrub,
  prompt rendering.

### Rollout notes

- Server changes need the daemon restarted (and a quick tunnel gets a new address on restart).
- Web changes need `npm run build` (the daemon serves `web/dist`).
- The first restart runs the `pages.worktree` migration; an older vibeboard cannot open that database.
- Repos with submodules under an app's inputs get a new inputs key once: those screens show stale.
- The web bundle gains lazy chunks (`cm-*.js` and one per language mode); the main bundle does not grow from the
  editor.

## What was built, and what is left

Built as planned, with these choices made along the way (details in the code's header comments):

- **A1** parsers (porcelain v2 upstream/ahead/behind/submodules, worktrees, stashes, submodules, branches),
  `userGit` (owner actions: the terminal's environment, `GIT_EDITOR=true`, process-group timeouts so a hook or a
  signing prompt never leaves `index.lock` behind), `workTree`/`inCheckout`/`requireWritable`, test helpers
  (`test/helpers/git.ts`), warm.test.ts isolated from the global git config, DESIGN principle 4 reworded.
- **A2** working tree, hunks (byte-exact patches, so non-UTF-8 files stage and discard correctly), discard with
  `refs/vibeboard/discards/<n>` and Undo, ignore, commit/amend (hooks and signing untouched; output shown),
  suggestion, push (`git.boardPush`, off by default), settings `git.boardPush` and `git.recaptureOnSave`.
- **A3** stash by sha, branches, worktrees (labelled; vibeboard's warm/verify checkouts and T3's worktrees are
  never removable or writable), worktree pages (migration v7 `pages.worktree`; captured as they are, never
  reset; no worktree setup or install in the owner's folder), submodules, submodule-aware inputs keys
  (`reachesInside`/`coversPath`; byte-identical keys for repos without submodules), taint on an inputs change,
  submodule HEAD polling.
- **A4** MCP `git_status`, `git_diff`, `git_stage`, `git_commit`, `git_stash` (the caller's own checkout only;
  amend of a pushed HEAD refused; pop/drop only of the checkout's own entries) and `vibeboard git status |
  worktrees | submodules`.
- **A5** the Git tab (header with branch switcher, Fetch, Push; Changes with per-hunk actions; commit box;
  stashes; worktrees; submodules; the commit graph), one shared `DiffTable`, Settings → Git switches.
- **B1** element maps with a component table (`components`, `react`, element `c`/`p`), React 18 `_debugSource`,
  React 19 `_debugStack` mapped back through Vite inline maps, `.map` files, the `SourceMap` header and index
  (sectioned) maps, fetched from Node within a time budget; `guestMap` is an allow-list.
- **B2** code read (working tree), compare-and-swap save (`HttpError.details` carries the conflict's hash),
  find and locate; `scopeFor` screens and the `edit` trigger after a save.
- **B3** the code viewer layer (`?code=`, `?codefind=`), CodeMirror chunks, conflict dialog with Compare, the
  recapture bar; opened from the Files panel (Browse now reads the working tree on the base and worktree
  pages), diffs, the Git panel, the inspector's Code action and Alt-click on an element.
- **B4** the Components tab (tree, highlights of an instance or every instance of a type, sources, comment on a
  component), component targets (`ElementTarget.about`, built by the daemon, refused for guests, stripped by an
  allow-list `guestTarget`), SSE comment events scrubbed like REST (an existing leak of `target.component` and
  `source` to guests is fixed), `component.*` prompt variables and the `comment` prompt's Component line,
  `get_comment`'s `component`.

Left for later:

- **Seen in a browser:** nothing of the new UI has been opened in a browser here (no build, no preview). It needs
  a pass after `npm run build` and a daemon restart: the Git tab sections (and their phone sheets), the code
  viewer (light/dark theme, conflict dialog stacking), the Components tab and its highlights.
- **Line-level staging** (hunks only today).
- **Next.js sources:** server-component frames that point into `.next/server` are left out (mapping them needs the
  chunk's map from disk or Next's own endpoints); a dev server on https with a self-signed certificate needs
  `ignoreHTTPSErrors` before its maps can be fetched; the 150-URL cap and the in-page 3,000-instance cap are
  untested.
- **Prompts:** the `reply` template (a comment added to a live task) and the `ask` comment block do not carry the
  component line yet; templates the owner overrode keep their own text (the variables are there).
- **Worktree pages:** the board header's git state on a worktree page is still the main checkout's (the Git tab
  shows the worktree's); a work page whose base explore page is a worktree page reads a fresh state per guest read.
- **Apply's ff-only landing** is not queued with owner actions on the same checkout (they meet at git's
  `index.lock`, which fails cleanly).
- **MCP:** the server's instructions text does not mention the git tools yet; `vibeboard git status` has no
  `--capture` (it prints the command to run).
- `web/src/git/state.ts` (the panel's store) is only partly unit-tested (it imports React and zustand).

Part C (the design system on the board, and right-click menus) is built; its plan and what is left are in
docs/plans/design-system-and-menus.md.
