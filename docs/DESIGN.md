# vibeboard — design (v2)

vibeboard is a visual layer over T3 Code for UI work. One app per machine handles any
number of projects (repos). For each, it captures every screen of the app with
end-to-end flows (Maestro for iOS/Android, Playwright for web), lays the
screenshots out as a whiteboard of user flows, and turns a comment pinned on a
screenshot into a T3 thread that changes the code. When the agent's turn ends,
vibeboard re-runs the flows from the agent's worktree and shows the result as a *try*
next to the screen. The user compares tries, picks one, and vibeboard lands it on the
branch the screenshot came from, pushes, settles the T3 thread and resolves the
comment.

It started as a generalized flow board for one app. Its features are kept and its weak
spots are designed out. The decisions marked ⚑ came from an adversarial review of this design.

## Principles

1. **E2E first.** A screen exists on the board only because a flow reached it and
   took a screenshot. Asking for a new flow means writing the e2e flow first; the
   screens follow from running it. No hand-taken screenshots, ever.
2. **Every screenshot is a git state.** A shot records the exact working-tree
   content it was taken from (a tree hash anchored by a ref, uncommitted and
   untracked files included), the HEAD commit, the branch and the checkout.
3. **vibeboard does the bookkeeping, the agent does the code.** ⚑ Capturing at the end of
   an agent's turn is vibeboard's job, not something the prompt asks the agent to
   remember. The agent *can* call `capture` while working (to check its change) and
   `submit_iteration` (to label a try), but a try appears even if it calls neither.
4. **Never touch the user's index, working tree or branches unasked.** ⚑ All git
   writes vibeboard makes on its own are plumbing (`commit-tree`, `update-ref` with
   compare-and-swap, `merge-tree --write-tree`) plus fast-forward-only merges that
   git itself refuses when they would overwrite local edits. No `merge --squash`,
   `commit`, `stash`, `reset --hard` or forced worktree removal in a user checkout.
   An owner's click in the board's Git panel or code editor *is* asking: it runs real
   git (`add`, `restore`, `apply --cached`, `commit`, `stash`, `switch`, `worktree`,
   `submodule update`) in the owner's own checkouts, as a terminal would. Never forced
   unless the owner ticked it, never `--no-verify` or `--no-gpg-sign`, never a config write.
5. **Always T3, and a superset of it.** Every change runs in a T3 thread. vibeboard
   shows T3's state (status, model · variant, runtime mode, pending requests, PRs)
   and lets the user act on it (answer, approve, stop, change model) without leaving
   the board.
6. **Many projects, one machine.** One daemon serves every project; devices, ports,
   the T3 connection and the MCP registration are machine-wide.
7. **Everything is MCP.** Anything a person can do in the app, an agent can do over
   MCP; everything the app shows can be read and subscribed to as a resource.
8. **Local first, shareable.** A guest link (through a tunnel) lets teammates
   comment; nothing a guest writes reaches an agent until the owner approves it.

## Nouns

| Noun | What it is |
| --- | --- |
| **Project** | A git repo registered in vibeboard, with a `vibeboard.config.json`, matched to a T3 project by workspace root. |
| **App** ⚑ | A section of the board: one configured app of the project (`mobile`, `dashboard`, `landing`), with a platform (`ios`, `android`, `web`), a runner, its inputs (paths that affect its UI) and its dev servers. Several apps may share a platform. |
| **Flow** | An e2e test file (Maestro YAML or Playwright spec) of an app. A lane on the board. |
| **Screen** | A named screenshot (`chat-thread`), unique per project. A card in the lane of the first flow that takes it; other flows that reach it draw cross-lane arrows. Has aliases (renames). |
| **Shot** | One PNG of a screen from one run, with its git state. |
| **Version** | A screen's baseline history: v1, v2… Only shots on a real branch (the main checkout, or a try once applied) become versions. |
| **Run** | One execution of one or more flows of one app on one table at one git state. |
| **Station** | A project's desk: a checkout vibeboard keeps (node_modules and build caches stay in it), with its dev servers. A thread works in a station instead of in a fresh worktree. Up to 6 per project, made as threads need them. |
| **Table** | A device slot (simulator/emulator, or a browser slot for web). Machine-wide. Leased by a run. |
| **Dev server** | Metro, a web dev server or an API, started from one checkout on allocated ports. |
| **Comment** | A pin on a shot (x%, y%) with optional annotations and attachments, or a note on the board; with replies. |
| **Task** | T3 work on 1..N comments (or an explore / new-flow / fix-flow / regression job): a T3 thread in its own worktree, forked from the exact state the user commented on. |
| **Try** ⚑ | One round of a task's work captured from its worktree: a snapshot commit plus the shots. Called *Try 1, Try 2…* — never *vN*, which is reserved for versions. |
| **Guest** | A named, revocable share link scoped to projects. |

## Git coupling

### The state of a checkout ⚑

`state(checkout)`:

1. Resolve paths with `git rev-parse --git-dir --git-common-dir --git-path index`
   (works in linked worktrees where `.git` is a file).
2. Fast path: `git status --porcelain=v2 -z --untracked-files=all`. Nothing reported
   ⇒ `tree = HEAD^{tree}`, `dirty = false`.
3. Otherwise copy the real index to a per-checkout vibeboard index
   (`--git-path vibeboard-index`, kept between calls so stat data makes `add` cheap),
   `GIT_INDEX_FILE=<it> git add -A` (untracked files over 5 MB are skipped and the
   state marked `partial`), `git write-tree`. Every exit code is checked; a failure
   gives state `unknown`, never `clean`.
4. `inputs`: per app, a hash of `git ls-tree -r <tree> -- <app.inputs globs>` plus the
   content hash of the app's env files ⇒ "did anything this app's UI depends on
   change". Defaults: the app's source dirs, root `package.json`, the lockfile and
   root config files.
5. **Anchoring:** each run's start state is committed with
   `commit-tree <tree> -p <head>` and kept at `refs/vibeboard/runs/<runId>` (one ref per
   run; deleted when its shots are pruned), so `gc` never drops a tree the board
   still shows and any two states can be diffed later. A `bad object` is reported as
   "history expired".

### What a shot carries

`{ screenId, app, runId, imageHash, width, height, checkout, head, branch, tree,
dirty, inputsKey, committedAs, tainted, taskId?, try?, version? }`.

`committedAs` fills in once a commit on the branch has the same `inputsKey`, which
flips the *uncommitted* badge to the commit.

### Tainted runs ⚑

The state is taken at run start (after the dev server reports a finished bundle)
and again at the end. If they differ, the run is *tainted*: its shots are kept for
looking at but never become versions or tries, and the run offers *Re-run*. Run
artifacts are written outside the checkout (`~/.vibeboard/projects/<id>/runs/`).

### Versions and noise ⚑

- Leasing a table pins the device: `simctl status_bar override` (9:41, full battery) on
  iOS, System UI demo mode (9:41, full battery, no notifications) and no animations on
  Android, appearance, locale, and a stable per-table fixture stamp.
- A new shot becomes a new version only if a perceptual diff (pixelmatch, threshold
  configurable, plus masked regions per screen in config) says it differs from the
  current version. Otherwise it only *confirms* the current version at the new git
  state.
- If pixels change but the app's `inputsKey` did not, the screen is marked *flaky*
  instead of getting a version.

### Badges on a screen

| Badge | Meaning |
| --- | --- |
| **uncommitted** (amber, dashed) | Current version was captured from uncommitted changes. |
| **stale** (grey stripes) | The app's inputs (or the flow's own `watch` globs) changed since the shot; lists the files; one click recaptures. |
| **try ready** (violet) | A task has a try for this screen waiting for review. |
| **unexpected** (magenta) | Changed on a commit recapture with no task or comment asking for it. |
| **failing** (red) | Its flow failed on the last run; the last good shot stays, with the failure step. |
| **flaky** (grey) | Pixels changed without inputs changing. |
| **NEW** | First appeared in the last three days. |
| **v2, v3…** | Has older versions; opens the version viewer. |
| **from main** | No shot on the viewed branch; showing the base branch's. |

### Recapture triggers and priorities ⚑

- **Commit:** a new commit on the main checkout's branch that changes an app's
  inputs queues that app's affected flows (setting: on by default).
- **Uncommitted edits:** marks affected screens stale (debounced); *Capture
  uncommitted* is a button (auto is a setting, default off).
- **Branch switch:** the board follows; screens without a shot on this branch show
  the base branch's with *from main*.
- **Priorities:** task captures > manual > automatic. Automatic runs coalesce to the
  newest commit and yield to waiting runs between flows.

## Stations

A fresh worktree per thread starts cold: no `node_modules`, no build cache, no dev server. So a thread works in a
**station** instead: one of a few checkouts per project that vibeboard keeps at `~/.vibeboard/projects/<id>/warm/<n>`.
Ignored files stay in it from one thread to the next, so the install runs only when what it depends on changed, the
dev servers started on it stay up, and a capture runs where the code already is (no copy into another checkout).

- **Launch.** A free station is switched to a new branch at the thread's fork (`checkout -B vibeboard/<slug>-<n>
  <fork>`), its env files are copied and its dependencies installed, and T3 runs the thread there
  (`workspace: existing_worktree`). The station, in this order: a free one already at the fork, a free one, a new
  one (up to the project's limit: `worktree.stations` in vibeboard.config.json, else the Stations setting, 4), then
  the station of the thread that has waited for its owner longest (it is parked). None: the thread waits in line
  and starts when one comes free.
- **Park.** A thread that only waits for its owner (a try to review, an answer, an open PR) gives up its station:
  its branch stays, and its working tree, untracked files included, is kept as a commit at
  `refs/vibeboard/tasks/<task>/parked`. The folder is detached and cleaned for the next thread.
- **Come back.** A message to a parked thread brings it back first: its branch is checked out in the same folder
  (T3 runs the thread there) and the parked tree is put back as uncommitted work. While a thread at work has that
  station, the message waits for its turn to end.
- **End.** Applied or discarded: the station is free at once. Failed: parked, so a heal can bring it back.
- **Never dropped.** A station is never synced over (captures of other checkouts skip it), never switched under a
  capture, and never removed. What a folder holds that no thread explains is committed to
  `refs/vibeboard/stations/<project>/<slot>/stray-<time>` before the folder is switched. A parked thread's agent no
  longer has the folder: a turn that starts anyway (the owner wrote to it in T3) is stopped, the thread is brought
  back, and it is told to go on.
- **The chain.** Each station shows, one line each: code (branch and commit), dependencies, dev servers, the
  project's local stack, and the device in use. The board has a strip of stations under the canvas; the Stations
  page has every project's.
- **The local stack is kept warm.** When a thread moves into a station, and every minute while one works, the
  project's Docker stack is started when it is down, and Docker itself first when it can be started without a
  password. Only for a project whose captures use the local stack, and never against the owner: a stack the owner
  stopped stays stopped until they start it.
- Stations are off with the setting, with `worktree.stations: false`, or with `worktree.warm: false`; a thread
  then gets a worktree of its own, as below. Threads started in a checkout that exists (Fix with AI), in the main
  checkout (root mode) or bound to a thread T3 already had are not moved.

## Tables and dev servers

- **Dev servers belong to a checkout.** Ports come from a per-machine allocator
  (ranges in the config). They start lazily on the first run from that checkout, stop
  after 10 idle minutes (LRU cap on how many stay warm), and restart with `--clear`
  when their env changes. Before every run vibeboard checks that the process listening on
  the port has the run's checkout as its cwd (`lsof`), so a run never screenshots
  another checkout's server. ⚑
- **Tables are devices**, machine-wide. One flow at a time per table (two Maestro runs
  on one simulator kill each other's XCUITest driver). vibeboard creates
  `vibeboard-<platform>-<n>` simulators and emulators (Android: an AVD booted on a console
  port of its own, so its adb serial `emulator-<port>` is the table's udid; Metro and the
  dev servers are forwarded with `adb reverse`, so the app reaches them at localhost
  as on a simulator), installs the dev build per project and records
  its native fingerprint; a run needs a table whose installed fingerprint matches the
  checkout's, otherwise it fails fast with "native change: dev build required" and a
  *Build* action (builds cached under `~/.vibeboard/builds/<fingerprint>`). ⚑
- **Lease:** a run takes a free table of its platform or queues by priority. A run
  started for a task thread records the T3 run id that was active; the lease is kept
  between that thread's captures and freed when **that T3 run** reaches a terminal
  state, when the agent calls `release_table`, after 10 idle minutes, or when the
  owner presses *Free*. Freeing kills the run's process group and any leftover
  `xcodebuild`/driver processes on that udid. ⚑
- **No T3 device mirroring by default** ⚑: T3's device sessions are not exclusive and
  its device tools would start a second driver. Prompts tell agents to verify only
  through `capture`; vibeboard detects foreign drivers on a leased udid and marks the
  run tainted.
- **Tables view:** each table with a live thumbnail, state, the checkout and dev
  server it points at, the holder (task, T3 thread title, model · variant, state),
  held-for time, *Free*; the queue with priorities; dev servers per checkout with
  ports, memory, *Stop*.

## Runs

`{ id, projectId, app, flowIds, tableId, checkout, git, treeAfter, tainted, trigger,
priority, taskId, threadId, requestedBy, status, progress, attempt, retryReasons,
error, failure: {flowId, step, shotUrl}, shotIds, newVersions, timestamps }`

- **Maestro** ⚑: one `maestro --device <udid> test --test-output-dir <runDir>/<flow>
  -e …` per flow; screenshots harvested from `takeScreenshot/*.png` (never
  `screenshots/`, which are failure captures), steps from `commands.json` (which
  holds the `-e` secrets and is never served to guests). Every flow gets
  `VIBEBOARD_METRO_URL`, `VIBEBOARD_DEV_CLIENT_URL` (`<scheme>://expo-development-client/?url=…`),
  `VIBEBOARD_APP_ID`, plus the app's env. `vibeboard init` writes a
  `.maestro/vibeboard/launch.yaml` subflow (clearState, openLink, tap "Open" if asked,
  wait for the bundle, dismiss the dev menu); flows start with it.
- **Playwright** ⚑: vibeboard generates a wrapper config that imports the repo's, removes
  `webServer`, sets `baseURL` from the checkout's dev server, `outputDir` and a JSON
  reporter. Screens come from attachments named `vibeboard:<screen>` written by a tiny
  `shot(page, testInfo, name)` helper that init writes into the repo.
- **Custom** ⚑: a command template given `{udid, metroUrl, baseUrl, shotsDir,
  runDir, flows}`; it must not take its own device lease, and reports
  `{screen, file, flow, step}` entries in `$VIBEBOARD_OUT` (or flat `<screen>.png` files).
  A project's own runner can be used this way with the simulator pool switched off.
- Device recovery (XCUITest dropped, AutoFill, stale `xcodebuild`; Android: the emulator
  offline, Maestro's driver gone): reboot only that table's simulator or emulator, kill
  only its leftovers, retry up to the configured count; each
  retry reason shows on the run.
- **Runs view:** active and queued runs live (flow, step k of n, table, trigger, who
  asked, elapsed, log tail, cancel) and history (pass/fail, duration, shots, new
  versions).

## Comment → task → tries → apply

```
 comment ─ Send ─► task (or "Add to task #A" when the screen has one)
   fork  = commit-tree <shot.tree> -p <shot.head>  → refs/vibeboard/tasks/<t>/fork
   target = shot.branch
   a station on branch vibeboard/<screen>-<n> at the fork (see Stations), then
   T3 launchThread { existing_worktree: <station>, branch, runtimeMode, model }
   (stations off → { worktree, baseRef: fork, branch, startFromOrigin: false })
   (T3 down → task waits in the outbox, delivered when T3 is back)
 env files copied and dependencies installed in the station before the thread starts
 agent: "Starting: …" (reply_to_comment), edits, may capture to check
 T3 run ends ─► vibeboard: worktree changed since last try?
                  yes → capture the commented screens' flows + flows whose inputs changed
                        → Try n (snapshot refs/vibeboard/tasks/<t>/<n>, parent = worktree HEAD)
                        → notify "Try n of #12 ready"
                  no  → task "finished without changes"
                  capture failed → failure posted to the thread (fix-flow, bounded retries)
 user: task review panel — tries side by side, before/after per screen vs the fork,
       A/B any two tries, code diff, model · variant per try, regressions found
   ├─ reply ("bolder") → forwarded to the same thread → Try n+1
   ├─ Apply Try k → (below)
   └─ Discard → (below); the comment stays open with "Try again"
```

### Watch live

While a thread works, *Watch live* (the owner's, in the thread's side panel; `?live=n`) shows the commented shot
next to the same page served by the dev server of the thread's checkout: its station, its worktree, or the main
checkout for root threads. Edits show as the agent makes them through the app's own hot reload; apps without one
reload when the turn ends. A line at the bottom goes to the thread ("bigger") without waiting for a try. It is a
window, not a record: only the turn-end capture makes a try. Web apps only for now. A parked thread has no live
page until a message brings it back. `GET /api/tasks/:id/live?shot=` starts the dev servers when they are down and
answers `{ url, from }`; it is owner-only, and the board's CSP allows frames from local ports for it. It has no MCP
tool on purpose: agents check their work with `capture`.

### Apply ⚑

Never touches the task branch, the task worktree, or the user's index.

**One tap.** The Apply button plans in memory and lands the try at once. It opens the
Apply dialog only when the owner has something to decide: a conflict, a broken screen,
a large file left out, nothing ticked, or a push that would publish other commits. Its
▾ menu has the other ways to take a try: *Apply and push*, *Open a pull request*, *Copy
as a branch* (a local branch with the try as one commit), *Choose files…*. Progress, a
stop with the buttons that fix it, and the result show in place (`ApplyStatus`); a
stopped apply is never offered to self-heal.

**Target.** The branch the commented shot came from. When that is another thread's own
branch, the target is where that thread lands, so a try never lands on an agent's
working branch.

1. **Quiesce:** if the thread has an active run, `run.interrupt {holdQueue: true}`
   and wait for idle; snapshot any changes after the last try to
   `refs/vibeboard/tasks/<t>/wip`.
2. **Merge base:** `B = fork` normally; if the agent merged newer target commits into
   its branch (`git merge-base <try> <target>` is not an ancestor of the fork),
   `B = git merge-base <try> <target>`, and files that only differ because of the
   user's uncommitted state at fork time are flagged.
3. **Merge in memory:** `git merge-tree --write-tree --merge-base B <target> <try>`.
   Conflict ⇒ nothing touched; offer *Ask the agent to rebase* (the `rebase`
   template on the same thread) or *Open PR*.
4. **Choose files:** the Apply dialog shows the file diff target → result with
   diffstat; flags files untracked at snapshot time, outside the app's inputs, over
   the size cap, or from the user's own uncommitted state (unticked by default). The
   final tree is the target tree plus the chosen paths (temp index:
   `read-tree <target>`, `update-index` per path, `write-tree`).
5. **Verify:** if the final tree differs from the try's tree (the target moved or
   files were unticked) in a file some app shows, run the affected flows on it in a
   temporary worktree first; regressions block Apply unless overridden.
6. **Commit:** `commit-tree <final> -p <targetOld>` with the comment's text as subject,
   a `VibeBoard-Task: <id> try <k>` trailer, fixed dates (so retries produce the same
   hash), `-S` when `commit.gpgsign` is set. When signing fails nothing lands, and the
   owner chooses: try again, or apply without a signature. Never unsigned on its own.
7. **Land:** if a worktree has the target checked out (`git worktree list
   --porcelain`), `git -C <it> merge --ff-only <C>` there (git refuses, changing
   nothing, if local edits overlap — then vibeboard names the files and offers retry or
   PR). Otherwise `git update-ref refs/heads/<target> <C> <targetOld>`.
8. **Push** (policy ask / always / never): if `origin/<target>..C` holds commits other
   than C, show them and ask. `git push origin <C>:refs/heads/<target>`; a rejection
   leaves the task *landed, push failed* with Retry / Open PR.
9. **Close:** settle the T3 thread, resolve the task's comments with a reply naming the
   commit, free the table, recapture the target (the confirm run makes the new
   versions). If the confirm run shows regressions, the task reopens.
10. **Cleanup** after a grace period: snapshot the worktree if it changed, remove it
    without `--force` (T3 `vcs.removeWorktree`), delete the branch only if reachable
    from a vibeboard ref or the target; keep `refs/vibeboard/tasks/<t>/*` for 30 days.

Every step is recorded in an apply journal (planned → landed → pushed → settled →
resolved → cleaned) and checked before acting (is C already an ancestor of the
target? already pushed? already settled?), so a crash or retry resumes safely.

**PR instead of merge:** push `C` (or the try) to a new branch `vibeboard/<task>-try<k>`
and open a PR whose body has a before / after table of every changed screen (T3
`git.runStackedAction` with the thread id, so T3 links it). The task shows *In PR
#n*; when T3's PR snapshot reports merged, the comments resolve and the thread
settles.

**Discard:** interrupt → stop the worktree's dev servers → snapshot to `final` →
remove worktree (no force) → delete the branch if reachable → archive the thread. The
comments stay open with *Try again* (pick another model).

### Several comments, one task ⚑

A task owns 1..N comments. When a screen has a live task, the composer defaults to
*Add to task #A* (forwarded to the same thread); the free-form "existing thread" is a
picker of the project's T3 threads. Tries show *behind <target> by n commits
(includes #A)* when the target moved.

## T3 integration

- **Connect:** paste a pairing token (`t3 pair --scope orchestration:read --scope
  orchestration:operate --scope source-control:write --label vibeboard`), exchanged at
  `POST /oauth/token`; or vibeboard runs `t3 auth session issue` with those scopes. Kept
  in `~/.vibeboard/credentials.json` (0600). A top-bar badge shows connected / offline
  since … / token expires in n days / protocol mismatch, with *Re-pair*.
- **Wire:** one WebSocket (`/ws?wsTicket=…&orchestrationProtocol=2`), Effect RPC JSON:
  `Request` → `Chunk`* / `Exit`; the client `Ack`s every `Chunk`, answers `Ping`,
  reconnects from the HTTP snapshot's `snapshotSequence`. Command ids are persisted
  before sending and reused across transport retries (a definite rejection gets a new
  one), so retries never create a second thread.
- **Live state:** `subscribeShell` (threads), `subscribeThread` (a task's messages,
  streamed into the drawer), `subscribeServerConfig` (model catalog).
- **Model · variant:** `modelSelection {instanceId, model, options[]}`; labels from
  `server.getConfig` option descriptors ("Claude Opus 5.5 · High"). The send dialog
  shows *T3 default* plus overrides; each template can set model, variant and
  **runtime mode** (default: the user's T3 default, normally `full-access`). Change a
  live thread's model with `thread.model-selection.set`.
- **Superset actions** in the task drawer: answer or dismiss a pending request
  (`runtime-request.respond`), approve a plan, Stop (`run.interrupt`), retry
  preparation (`prepared-run.retry`), change model / variant / runtime / plan mode,
  open in T3 (`t3code://threads/<env>/<thread>`), and every project thread in a picker.
  Task threads get `thread.auto-settle.set {enabled: false}` so T3 never settles or
  cleans them up behind vibeboard's back.
- **Outbox:** sends while T3 is down wait in the task (*waiting for T3*) and go out
  automatically when it is back; cancellable.

### MCP registration ⚑

The vibeboard MCP server is registered at **user scope** with an absolute path, not
through a committed `.mcp.json`, so every T3 worktree and every provider gets it:
`claude mcp add -s user vibeboard -- <vibeboard bin> mcp`, the Codex `config.toml` entry, and
Claude Desktop. It works out the project from its cwd (`git rev-parse
--git-common-dir`), finds the daemon from `~/.vibeboard/daemon.json` (port, token, pid),
starts the daemon if it is not running, and in a repo vibeboard does not manage it lists
only the project-level tools and says so. Every prompt also carries the task id and a
CLI fallback (`vibeboard capture --task <id>`) for providers without MCP. vibeboard also adds
`mcp__vibeboard__*` to the user's allowed tools so approval runtime modes do not stall on
its tools.

### MCP (full support)

- **Transports:** stdio (`vibeboard mcp`, a thin pipe to the daemon) and Streamable HTTP at
  `http://127.0.0.1:<port>/mcp` (bearer token).
- **Tools** (with read-only / destructive / idempotent annotations and output schemas):
  - projects: `list_projects`, `add_project`, `project_overview`
  - board: `board_overview`, `get_screen` (image optional; a role variant by `role` or a
    `device` key like `desktop@member`), `get_shot`, `compare_shots` (diff image + %),
    `board_at` (time travel), `set_screen_roles` (the roles a screen is captured as and its
    primary role: decisions 8-13 of docs/plans/screen-flows-and-store.md)
  - comments: `list_comments`, `add_comment` (pin / note / annotations),
    `reply_to_comment`, `resolve_comment`, `approve_comment`
  - tasks: `send_to_t3`, `list_tasks`, `get_task`, `submit_iteration`, `apply_try`,
    `open_pull_request`, `create_try_branch`, `discard_task`
  - flows and runs: `list_flows`, `add_flow`, `capture` (returns within ~45 s with a
    run id if not finished; progress notifications meanwhile), `wait_run`,
    `list_runs`, `get_run` (log tail), `cancel_run`, `flow_health`, `quarantine_flow`
  - stations and tables: `list_stations`, `list_tables`, `release_table`, `free_table`
  - prompts and settings: `list_prompts`, `get_prompt_template`,
    `set_prompt_template`, `get_settings`, `update_settings`
  - sharing: `create_guest_link`, `list_guest_links`, `revoke_guest_link`
  - git, on the caller's own checkout (its task's worktree, else the one around its cwd):
    `git_status`, `git_diff`, `git_stage`, `git_commit` (hooks and signing as in a terminal;
    never pushes, never amends a pushed commit), `git_stash` (by sha). No discard, force or
    push tool; writes land only in the checkout around the caller's cwd (when known), never
    in vibeboard's page worktrees.
- **Resources** (subscribable): `vibeboard://projects`, `vibeboard://p/{project}/board`,
  `vibeboard://p/{project}/screens/{screen}` and `/image`, `vibeboard://p/{project}/shots/{shot}.png`,
  `vibeboard://p/{project}/comments/{id}`, `vibeboard://p/{project}/tasks/{id}`,
  `vibeboard://runs/{id}/log`, `vibeboard://tables`.
- **Prompts:** the templates (`comment`, `reply`, `explore`, `new-flow`, `fix-flow`,
  `regression`, `rebase`) with arguments.
- **Notifications:** progress for captures and applies, logging, list_changed.
- **Install:** `vibeboard mcp install [claude-code|codex|claude-desktop]`, also a button in
  Settings → MCP.

## Exploration and new flows ⚑

`vibeboard init` (or *Add project* in the app) takes a folder or a repository's URL. A URL is cloned first:

- **Whole or not at all:** git writes into a hidden folder beside the target, which gets its real name when the
  clone is complete. The stage and percent show as it runs; *Cancel*, or stopping the daemon, ends git and leaves
  nothing behind. Asking for a clone that is under way joins it.
- **`origin` or `upstream`:** the repository stays `origin` when this computer may push to it (`git push --dry-run`
  asks, and sends nothing). Someone else's repository, and every template, is named `upstream`. vibeboard only
  pushes to `origin`, so it can't push to those.
- **Private repositories:** when git isn't signed in over https on GitHub, GitLab or Bitbucket, the same clone is
  tried with the computer's SSH key. git never asks for a password.

Then, for a clone or a folder:

1. Detects apps: Expo / React Native (scheme from app.json, dev-client vs Expo Go vs
   bare), web frameworks (Next, Vite, Astro…), existing `.maestro` dirs and
   Playwright configs, the package manager.
2. Proposes `vibeboard.config.json`: apps, flows dirs, runners, dev servers and ports,
   `worktree.install` (`pnpm install --frozen-lockfile`) and `worktree.copyFiles`
   (`.env`…), `worktree.node` when the project's engines pin a Node major (e.g. `"22"`:
   the install uses the newest native nvm install of it), fixtures; shows it for confirmation; registers MCP; connects T3; adds
   the T3 project if missing.
3. **Explore:** existing flows run right away and fill the board. *Explore with T3*
   is a task like any other: the agent maps the app's routes, writes a flow per
   journey with a `takeScreenshot` on each screen (starting with the launch subflow),
   and its tries show as **proposed lanes** (dashed) on the board. *Add these lanes*
   is that task's Apply, which commits the flow files to the target branch.
4. **+ Flow:** a sentence ("guest checkout with a coupon") launches a `new-flow` task:
   write the e2e flow first, capture, and the proposed lane appears; Apply adds it.
5. **Failing flows:** the lane shows "failing at step 7 of 12 since <commit>" with
   Maestro's failure screenshot; *Fix with T3* launches a `fix-flow` task through
   the same review and Apply.

## The board

- **Sections** per app, **lanes** per flow (title from the flow's `name` / header
  comment / config), **screens** in flow order, **arrows** labelled with the step
  that led there; cross-lane arrows dashed. Auto layout; drag to rearrange (saved).
- **Comment mode** (C): click a screenshot to pin; click the board for a note.
  `@screen` / `@screen v2` / `@task#3` mentions as chips with autocomplete.
  **Annotate**: boxes, arrows, pen on the screenshot; **attach** reference images
  (paste / drop). Sent to T3 as image attachments (the shot with marks drawn on it,
  plus the references).
- **Version viewer:** timeline of versions (git info for each: commit or uncommitted,
  branch, which task/try made it), compare any two (side by side, swipe, onion, pixel
  diff with % changed), ← → B D Esc.
- **Task review panel:** tries as tabs, before/after grid per try, A/B tries, code
  diff, regressions, Apply / Open PR / Discard, model · variant per try.
- **Time travel:** a timeline in the top bar scrubs the board through history (the
  board at any commit, branch or tag), and *Compare* puts two refs side by side.
- **Branch panel:** branch, ahead/behind, files changed (committed / staged / unstaged
  / untracked) and the screens they make stale; narrow the board to them.
- **Comments sidebar:** Open / Working / Review / Resolved / To approve / Orphaned
  (screen gone — re-pin).

## Settings

- **Overview:** T3 connection and token expiry, MCP registration status, tables at a
  glance (free / busy / down, who holds them), running flows, open tasks, dev servers.
- **Tables:** add/remove tables, pin to a project, device type, idle timeouts, builds.
- **Prompts:** every template (`comment`, `reply`, `explore`, `new-flow`, `fix-flow`,
  `regression`, `rebase`) edited in place with the variable list, a live preview
  filled from a real comment, per-template model · variant · runtime mode, reset to
  default; machine-wide or per project (`<repo>/.vibeboard/prompts/<name>.md`).
- **Runs**, **Models**, **Sharing** (guest links, tunnel, owner passcode), **Git**
  (apply mode, push policy, cleanup grace, auto-recapture), **Notifications**,
  **MCP** (install per client, HTTP endpoint and token).

## Sharing

- The owner is whoever uses the app from this machine (loopback) or unlocks owner mode
  remotely with the passcode (hashed sessions, lockout keyed on the socket address,
  never on `X-Forwarded-For`).
- **Guest links** `/g/<token>`: named, scoped to projects, role comment or view,
  expiring, revocable; the name is bound to the token. Guest comments **and replies**
  are pending until the owner approves; only approved text reaches T3. Guests get a
  *Your comments* view (Pending → Approved → Being worked on → Try ready → Applied in
  abc123) and can see tries' screenshots, never code, logs, paths, process ids or
  thread internals.
- **Tunnel:** zrok reserved share (stable URL), Cloudflare quick tunnel, or Tailscale
  Serve/Funnel. T3 Connect cannot expose vibeboard (its relay reaches only T3's own
  server); the T3 port is never tunnelled.

## Multiple projects

- **Home:** every project with a strip of recent screens, open comments, tasks working
  / waiting for review, failing flows, branch, T3 project. *Add project* takes a
  repository's URL (cloned for you) or a folder, and lists T3 projects not yet in vibeboard.
- **Project rail** on the left of every page; `⌘K` jumps anywhere.
- Per project: config, board, comments, tasks, runs, prompt overrides, guest links.
  Machine-wide: tables, ports, T3, MCP, notifications, tunnel.
- URLs: `/`, `/p/<project>/board`, `/p/<project>/tasks/<n>`, `/p/<project>/runs`,
  `/settings/...`, `/g/<token>`.
- `vibeboard import flow-board <dir>` brings a flow board in (flows,
  screens, versions, comments, layout).

## Five more features

1. **Visual diff and regression guard** — pixel diff in every compare; *unexpected
   change* flags after commit recaptures, marked intended (new baseline) or sent to T3
   as a regression task.
2. **PR with before / after** — Apply as a pull request with a screenshot table, linked
   to the T3 thread; merging resolves and settles.
3. **Self-healing flows** — flow health (pass rate, flaky, failing step), *Fix with T3*,
   quarantine.
4. **Time travel** — the board at any ref; compare two refs screen by screen.
5. **Annotate and attach** — marks and reference images, sent to T3 as images.

## Notifications

Try ready, run failed, guest comment waiting, thread needs you, unexpected change,
applied, PR merged, push failed: in-app toast and inbox, browser notification, and an
optional macOS notification from the daemon.

## Storage

```
~/.vibeboard/vibeboard.db                 SQLite (WAL), the daemon is the only writer
~/.vibeboard/daemon.json              port, token, pid (MCP and CLI find the daemon here)
~/.vibeboard/credentials.json         T3 session, owner passcode hash (0600)
~/.vibeboard/projects/<id>/images/    content-addressed PNGs and attachments
~/.vibeboard/projects/<id>/runs/<run> run logs and artifacts (never served to guests)
~/.vibeboard/builds/<fingerprint>/    cached dev builds
<repo>/vibeboard.config.json          committed
<repo>/.vibeboard/prompts/*.md        committed, per-project prompt overrides
<repo>/.maestro/vibeboard/launch.yaml, e2e/vibeboard.ts   committed helpers written by init
```

## Architecture

- **Daemon** (Node ≥ 22.18, TypeScript run directly): HTTP API + Server-Sent Events,
  run queue, tables, dev servers, git watcher, T3 client, tunnel, MCP registry.
- **Web** (React + Vite): the app.
- **MCP** (stdio pipe + Streamable HTTP in the daemon).
- **CLI** `vibeboard`: `serve`, `init`, `projects`, `capture`, `git` (`status`, `worktrees`,
  `submodules`), `mcp`, `mcp install`, `share`, `doctor`, `import flow-board`, `worktree-setup`.

## Brand

vibeboard has its own mark, wordmark, favicon, app icon and a design system (light and
dark) — see `brand/README.md`.
