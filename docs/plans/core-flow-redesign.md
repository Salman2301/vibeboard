# The core flow, a calmer layout, git recovery and the local stack (Part E)

Status: planned, not built. Decisions first, then the layout, the API, the contracts between packages and what
is left open. Follows Part D
(docs/plans/local-env-and-annotations.md) and the design-system rules of Part C
(docs/plans/design-system-and-menus.md).

vibeboard has grown many features, and each one added a button. This part makes one flow the spine of the product and moves everything else out of its way.

## Problem

- Sending a comment to T3 takes 5 actions (C, click, type, open the chevron, pick *Send to T3*, Send). Then nothing
  opens: a toast says "Sent to T3 as task #N". Reviewing it takes 3 more clicks and a redirect to the task page.
- Nothing says whether a table is free, warming up or queued, and nothing reserves or warms one on send. Docker is
  started by hand from Setup.
- The turn-end capture runs every flow of the changed app, in full, not only the screen the comment was about.
- The "before" of a try is the screen's current version, not the shot the comment was pinned on.
- Nothing shows that work is going on, except the task chip deep in the side panel. The rail shows it only in a
  tooltip.
- Two drawing systems: the comment's Box/Arrow/Pen marks (they reach T3) and the top bar's *Annotate* (board
  drawings that never reach T3, and turning it on leaves comment mode). The element picker hides while a draw tool
  is on, and there is no parent/child control.
- The task page: the top bar repeats the project switcher, the T3 card crushes the title to "S..", stacks its
  buttons and wraps the branch over 5 lines (a stale `web/dist` with a `.t3card` CSS collision, plus a fixed 380px
  column). A big "No tries yet" card takes the main width while the conversation gets about 180px.
- The board's top bar has 14 controls. At 1280px the rail (56), pages nav (248) and right panel (360) take 664px,
  so the canvas gets 48% of the window and the panel's tabs are cut off. The panel width cannot be changed.
- An open conversation does not update while the agent writes: the daemon never emits `task.message`.
- The bottom bar cannot ask a plain question: every "ask" is a code-changing task.
- A failed pull shows git's raw text with Copy and Dismiss. Pull is hidden until Fetch says "behind".
- Many file lists (commit files, stashes, try diffs, apply lists) cannot open the file in the code viewer.
- Flows cannot sign up: every prompt forbids it, so onboarding screens cannot be captured.
- Nobody can see which Docker stack a project really talks to. A project's `.env` can point at another checkout's
  Postgres, and Start can fail on a port that other checkout's mail server holds.
- No database tools: no schema, no query, no migrations view.
- After *Add project* the owner lands on an Initialize button; local env, sign-ins and seeds are separate cards
  with no order.

## The core flow

This is the spine. Every screen serves it, and nothing else gets a top-bar button.

1. **Open a screen.** From the board, the pages nav or the command palette.
2. **Comment on it.** Press C or click *New comment* in the side panel. The panel's Comments tab turns into the
   composer: pick an element (with parent/child steps), drop a pin, or draw (box, ellipse, arrow, line, pen). Type.
3. **Submit** (⌘↵). It sends to T3 at once and starts a **thread**. The panel switches to that thread, in place.
4. **The thread finds a table.** A warm, ready table is used as is. Otherwise the thread line says what it is doing:
   "Setting up web-1 · installing deps", "Starting the local stack", or "Queued #2 for a web table". Warming starts
   on submit, while T3 still works, so the table is ready when the turn ends.
5. **While it works**, the rail logo has a moving ring, the project's monogram a dot, the thread row and the pin a
   pulse, the screen card a thin working border, and the tab title a "● ". The conversation streams live.
6. **Only the worked-on screen** is shown and captured: the thread's work page holds the commented screens, and the
   turn-end capture stops at the last asked screen.
7. **When done**, the same panel shows **before and after**: the commented shot (with its marks) next to the try.
   Compare, Apply, Another try and Discard sit right there. *Code* opens the component's source in the code viewer
   and *Design* opens the Design tab for that screen.
8. **Back** always works: Esc or the browser's Back closes the review, then the thread, then returns to comments.

Count, for the owner with T3 connected: C, click, type, ⌘↵. Four actions, no redirect. Today: eight, plus a page
change. The bottom bar does the same for free-form text: a **question** gets an answer in a popover above the bar,
and a **change** starts a thread like a comment does.

## Decisions

### Flow and threads

1. **"Thread" is the unit of work in all UI copy.** "Task #n" becomes "Thread #n" everywhere a person reads it.
   API paths, MCP tool names, the DB and the code keep "task". The vocabulary is fixed:
   - **Thread**: one piece of agent work (a DB task), linked to its T3 thread (*Open in T3* in its header).
   - **Comment**: a pin on a shot with its **replies** (the old comment "thread" sheet is now "Comment #n").
   - **Conversation**: the messages inside a thread (the inner tab called "Thread" today becomes "Conversation").
   - **Try**: what one turn produced. **Table**: a device table. **Warm checkout**: a prepared copy of the repo.
   The `ask` kind's label becomes "Change". `/p/:project/threads/:n` is an alias of `/p/:project/tasks/:n`.
2. **Send to T3 is the owner's default.** When T3 is connected and the draft is a pin, the composer's primary
   button is *Send* (to T3). *Comment only* is in the split menu and on ⇧⌘↵. Guests are unchanged (their comments
   wait for approval). No setting: one keystroke away is enough guard against an accidental send.
3. **After a send, the thread opens in the side panel** (`?panel=tasks&task=n`, a history entry), and the pin turns
   to "working". No toast with a link, no redirect. Esc goes back to what the panel showed before the draft.
4. **Each thread has one live line, the station** (`Task.station`, computed by the daemon). One sentence, shown on
   the thread row, in the thread header, on the comment's thread block and in the activity popover. Phases:
   starting (T3 preparing), working (with elapsed time and the last tool, e.g. "editing src/x.tsx"), queued (with
   the position for that platform), preparing table (sync, install, dev server, local stack), capturing ("2 of
   3"), ready (warm and idle), failed (the stored cause, first line). When the local stack is needed and down, the
   line says so and offers *Start*.
5. **Warm on send.** After the fork, the daemon starts a background prewarm: sync a warm slot to the fork's commit,
   run the install only when its fingerprint changed (`installKey`), start the commented app's
   dev server on that slot, and start the local stack when it is used for captures and down. A prewarm never leases
   a device table, runs below task captures, and yields its slot when a real capture needs it. Warm slots default
   to the number of web tables (2, was 1), so two threads do not wait on warm/0.
6. ~~**We do not hold a live browser at the screen during the turn.**~~ *Superseded (warm-up, decision 38):* a
   warm-up holds a device at the warm screen (a run with trigger `warm`: headless on web, the simulator left
   booted), only on a table free at the time, and yields it at once to any run that needs the table.
7. **Turn-end captures cover the asked screens only** (new setting `t3.captureScope`, `screen` by default, `app`
   for the old behaviour). With `screen`, the capture keeps the asked screens' flows, the thread's own and context
   flows and proposed flows, and drops the "every flow of a changed app" addition. Each flow stops after its last
   asked screenshot (Playwright: the open-session hold; Maestro: a copy of the flow cut after that screen, as
   `runner/open.ts` does). A try gets *Check other screens*, which captures the rest of the app into the same try.
   Apply's verify still runs everything, so regressions are still caught before landing.
8. **Before is the commented shot.** When a thread's comment was pinned on the pair's screen and device, the before
   side is that shot ("Commented · v4") with the comment's marks drawn on it. Otherwise it is the current version.
   Asked screens come first; others go under a collapsed *Also changed (n)*.
9. **Review happens on the board.** The thread detail in the side panel gets a **result strip** as soon as a try
   exists: the asked screen's before/after, Compare, Apply (primary), Another try, Discard, Code, Design. *Review*
   opens a full-canvas overlay on the same board (`?review=n`; Back and Esc close it), holding the existing tries
   view. The 720px work drawer (zustand state, invisible to Back) is removed. A thread with a work page opened at
   `/p/:p/tasks/:n` redirects (replace) to that page with the thread open. Threads with no work page (init, seed,
   explore), guests and phones keep the standalone thread page, redesigned (decision 16).
10. **The bottom bar asks questions.** New kind `question` (the default in the bar), with Change, Explore and New
    flow as the other kinds. A question runs in the project root with no worktree, read-only access
    (approval-required runtime), a `question.md` prompt ("answer, do not edit files"), and no capture. It settles
    to `answered`. The answer streams into a popover above the bar with *Make this a change* (relaunch as `ask`
    with the same text and context) and *Open thread*.
11. **The conversation is live.** The daemon emits `task.message` when a thread's latest message changes, and the
    view also reloads (at most once a second) when `latestMessage.updatedAt` moves. When the user has scrolled up
    and new text arrives, a *Jump to latest (n new)* button shows. While the thread works, a footer line shows
    "Working · 3m 12s · editing src/x.tsx" (`ThreadInfo.activity`, the last tool item).

### Comment mode

12. **One composer, in the side panel.** On desktop the composer renders at the top of the Comments tab, not
    floating by the card. Opening a draft opens the panel. Top to bottom: the screen and device, the target, the
    text, the tool row, attachments, and the Send split button pinned to the panel's bottom. The floating card stays
    only for sticky notes on the empty board and on phones.
13. **The tool row is the only drawing toolbar.** Select element (default on web shots with an element map) · Pin ·
    Box · Ellipse · Arrow · Line · Pen, then ink colours, three stroke sizes and Undo. It reuses Annotate's look and
    `constrainEnd` (shift snapping). Every mark is drawn on the shot, saved with the comment and rendered into the
    image T3 gets (`Annotation.kind` gains `ellipse` and `line`, plus an optional `stroke`). Old clients ignore
    unknown kinds.
14. **The element selector is back, with breadcrumbs.** The Target section shows the picked element's path, e.g.
    `main › StatCard › div › button "Save"`, from `elementPick.ancestors()`. Each crumb is clickable and
    outlines its box on hover. Up and Down buttons (keys `[` and `]`) move to the parent or first child and move the
    pin to its centre. Clicking another element while drafting retargets the draft. The component menu ("About
    StatCard · 3 here") stays on the last crumb. Shots without a map show the tool off, "Web captures only".
15. **Annotate leaves the top bar.** Board drawings (Part D) stay reachable: in comment mode, a drawing tool used
    on the empty board (no screen under the pointer) draws a board item, and D and the board menu still turn it on.
    Comment mode no longer switches a separate annotate mode on or off.

### Layout and navigation

16. **The thread page is rebuilt.** Full width, 16px/20px padding, no 1360 cap. The header is one row: title
    (ellipsis, with a min width), state chip, station line, Stop, Open in T3, and a ⋯ menu with Model and Access.
    Branch, lands on, forked at and worktree move into a *Details* popover with copy buttons (monospace, one line,
    ellipsis). `lastError` stays visible. With no tries, the conversation takes the main column and the tries are
    one status line ("No tries yet · captured when the turn ends"). With tries, tries are the main column and the
    conversation sits in a resizable right column (default 420px). The conversation's height is the viewport minus
    the bars, never 180px.
17. **One project switcher.** The pages nav header is the project switcher. The top bar never shows ProjectCrumb
    while the nav is visible, on any page, so task, setup and runs pages lose the duplicate.
18. **One top bar per page, 44px, at most 6 controls on the board.** Left to right: nav toggle, page title ▾ (the
    page menu when the nav is hidden), *View* ▾ (roles, devices and sections in one popover; a count when filters
    are on), spacer, branch ▾ (with *Time travel…* inside; a pill shows only while `?ref` is set), *Capture* ▾ (with
    *Explore with T3* and *New flow*), panel toggle, account. Removed: the Public/Member/Locked chips, the explore
    budget "20", *Explore with T3*, *Annotate*, the comments toggle (the panel toggle does it), the bell (the rail's
    Inbox has the count) and "1 running" (the logo's activity ring does it).
19. **Explore with T3 lives where it is needed**: the bottom bar's Explore kind (with the budget), the Capture menu,
    the empty board and the onboarding checklist.
20. **Panels are resizable and remember their width.** A 6px handle (role=separator, arrow keys ±16px, double-click
    resets, dragging below the minimum collapses). Widths are saved in localStorage: `vibeboard:shell:panel-w`
    (right panel, default 360, 300 to min(720, 55vw)), `vibeboard:shell:nav-w` (pages nav, default 248, 200 to
    360), `vibeboard:task:side-w` (thread page conversation column, default 420). The open/closed keys stay.
21. **The pages nav can float.** A new pref `vibeboard:shell:nav-pinned`. Unpinned, the nav is a 248px overlay
    opened by ⌘\\, by the title ▾ or by hovering the active project's monogram; it closes on Esc or an outside click
    and does not reflow the canvas. Default: pinned only at 1440px and wider, unless the user's saved
    `nav-collapsed` already says otherwise. Below 1100px the right panel also overlays instead of shrinking the
    canvas.
22. **The rail is 48px** and shows activity: the logo gets an agent-coloured ring while any thread works or any
    capture runs; the project monogram gets a dot. Clicking the logo (or ⌘J) opens the **activity popover**: working
    threads with their station line and running captures, each a link to its thread. This replaces RunsIndicator.
    `document.title` gets "● " while anything works.
23. **Back is reliable.** `navigate()` keeps an index in `history.state`; `back(fallback)` uses it instead of
    `history.length`. The thread page's back link goes to the thread's own page. Esc closes, in order: the review
    overlay, the open comment, the open thread, then Files/Git/Design back to Comments. The bottom bar opens the new
    thread, not the thread list.
24. **The side panel's tabs fit.** Comments, Threads, Files, Git, Design show as icon plus label from 400px and as
    icons with tooltips below.

### Git

25. **A failed pull is classified by the daemon.** `GitActionResult.pull` = `{ kind, files, ahead, behind,
    upstream }` with kind `local-changes`, `untracked-in-way`, `diverged`, `auth`, `network` or `other`. Decided
    from repo state first (ahead/behind after the pull's own fetch; dirty paths intersected with what `@{u}`
    changes), and only then from English text for auth and network, because git runs with no locale set.
26. **Pull recovery works like lazygit.** The pull route takes `{ mode?: "ff-only" | "stash" | "merge" | "rebase",
    confirm? }`. `stash` runs, in one checkout lock: stash push (with untracked, a named message), pull --ff-only,
    then pop by the recorded sha (never `stash@{0}` blindly). If the pull fails, the stash is popped back and the
    answer says `restored`. If the pop conflicts, the answer is ok with `stashKept`. `merge` and `rebase` need
    `confirm`. The Git panel shows one callout per kind instead of raw output: *Stash, pull and reapply* (primary),
    *Fix with AI*, *Discard them…* for local changes; *Rebase my n commits*, *Merge*, *Fix with AI* when diverged;
    *Copy command*, *Retry*, *Fix with AI* for auth and network. Git's text is in a collapsed disclosure. Pull shows
    whenever there is an upstream; "Already up to date" is a neutral toast.
27. **Merges and rebases can be finished in the app.** An operation banner under the Git header: "Rebasing main
    onto origin/main · 2 of 5 · 3 conflicted", with Continue (off until no conflicts), Skip (rebase and
    cherry-pick), Abort (asks first) and Fix with AI. Conflicted rows get *Keep <branch>* for each side (labels from
    `conflictSides`, because ours and theirs swap in a rebase) and *Open to resolve*. In the code viewer each
    conflict block gets *Keep ours · Keep theirs · Keep both* and ⌥↑/⌥↓; the header counts conflicts left and
    offers *Save and mark resolved*. This replaces the git-and-code plan's "abort and continue stay in the
    terminal" (that plan is updated in the same change).
28. **Fix with AI runs in the page's own checkout.** A new internal launch flag (never read from HTTP) runs the
    thread in that directory without forking a worktree; the prompt is built by the daemon from fresh git state and
    git's output (8 KB cap) and forbids force-push, `reset --hard` and dropping a stash without asking. For a task
    worktree it sends the text to that thread instead. The Git header shows "Thread #n is fixing this".
29. **Every listed file opens in the code viewer.** Commit files and diffs, stash files, Changes rows (an inline
    button and ⌘-click), the Files panel (*Open* primary, the external editor secondary), the branch popover, try
    diffs, the apply dialog's files and conflicts, paths in git's output, and flow paths on the Runs page. Files of
    a commit or stash open the current file and say so; deleted files are off. Try diffs open the thread's worktree
    through a new read-only route (`codetask` in the URL), so the board's checkout is never shown by mistake.

### Local stack, database, test accounts, onboarding

30. **The stack is identified, not assumed.** `GET /local-env/stack` resolves the compose project name, its
    containers, and, for every service URL in `localEnv.env` and the copied `.env` (host and port only, never the
    value), which container publishes that port and which compose project and folder own it. `owner` is `this`,
    `other-checkout` (e.g. acme-bak), `unmanaged` or `none`. Port conflicts are listed.
31. **The env chip shows it in one line**: "acme-bak · pg :5432 · redis · mail · 4/4", green, amber (some down)
    or red (a target port held by nothing, or a conflict), with "(from acme-bak)" when another checkout owns it.
    A popover lists services, ports, health and which key points where, with Start, Stop and Logs. It sits in the
    pages nav header, the thread page header and each Tables card. Never in the top bar.
32. **Conflicts get one-click fixes.** *Use that stack* saves `adopted` in localenv.json; Start then says the stack
    is adopted and logs, ps and DB tools use it. *Stop it and start ours* stops the other compose project (asks
    first), then starts ours. Pinned `container_name` entries get a note: two checkouts cannot both run this stack.
    Still one stack per project.
33. **Database tools are a Setup section**, not a new page: a table list with row estimates, the selected table's
    columns and indexes, a SQL editor (CodeMirror, plain mode) with Run (⌘↵), results capped at 1000 rows and 256
    KB, copy as CSV, and a migrations strip ("prisma · 255 applied · 2 pending · Run migrations"). Read-only by
    default (Postgres `default_transaction_read_only`, MySQL read-only session, SQLite `readOnly`); writes need the
    switch and a confirm per run. Only a local target is ever touched (`pointsHere`); production data without a
    local env in use refuses. The UI says read-only is a guard against mistakes, not a security boundary. No new
    npm dependency: `docker exec` psql/mysql and `node:sqlite`.
34. **Migrations are counted without a CLI**: prisma, drizzle, knex, supabase, rails and alembic folders against
    their tables. *Run migrations* uses `localEnv.migrate` (default: the detected `migrate` script) under the seed
    target guard.
35. **Fresh test accounts are an owner setting.** `ProjectSetup.signUp = { enabled, domain, localPart, cleanup }`
    (Setup → Sign-ins, one switch with a preview "vb+r7k2@example.com"). Each run then gets `VB_SIGNUP_EMAIL`
    (a fresh plus-address per run), `VB_SIGNUP_PASSWORD` (random, redacted), `VB_SIGNUP_NAME`, `VB_RUN_ID`, and
    `VB_MAIL_API` when the stack has mailpit or mailhog. Issued emails go to `signups.jsonl`. The prompts allow
    sign-up only for sign-up and onboarding journeys, only with these variables (`signup-*` / `onboarding-*`
    flows); every other flow still signs in as a role; seeds never sign up. Refused on production data without a
    local env in use.
36. **Fresh accounts are cleaned up.** A `localEnv.cleanup` command (written by the seed task when sign-up is on)
    gets `VB_SIGNUP_EMAILS` and deletes them, after each run when `cleanup: "after-run"`. Sign-ins shows "12 fresh
    accounts, 3 not cleaned · Clean up now". Nothing is deleted without that command.
37. **Onboarding is one checklist.** After *Add project* the owner lands on `/p/:slug/setup` with the init task
    already started (it is read-only). A *Get started* checklist sits on top: 1 Read the repo (~2 min, the proposal
    and Confirm inline), 2 Explore the pages (~3–5 min, in the background), 3 Local services (~2–4 min the first
    time), 4 Sign-ins and test data (migrate and seed, or Auto-seed with AI; the sign-up switch is here), 5 Warm
    table ready (~3 min the first time, seconds after). "About 10 minutes the first time, then quick UI changes",
    with an elapsed timer. One primary button per row; *Do the rest for me* chains 3 to 5 in the daemon, one step
    at a time, stopping on the first failure with its reason; 1 and 2 run alongside. Rows can be skipped. The board
    shows a one-line strip "Setting up · step 3 of 5 · Open" until done; the home card shows "Setup proposal
    waiting · Review" for projects stuck at `proposed`.
38. **Warm-up = a worktree on the latest main + a device held at the warm screen.** `POST /api/p/:project/warm/prepare`
    (Prepare, onboarding step 5, *Do the rest for me*) takes a warm slot (made when missing), fetches the base
    branch from its upstream remote into `refs/vibeboard/base/<projectId>` (never the owner's branches,
    remote-tracking refs, index or tree; the local branch wins when it contains the fetched tip, and when the two
    have diverged, with a note naming the counts, since the board's flows and config are read from the owner's
    commits; no remote or a failed fetch: the local tip, with a note), syncs the slot there, installs when the
    fingerprint changed and starts the dev servers and stack (of the commented app, else the first web app with a
    warm screen). Then each app opens a device at each warm pick, a screen as a role (default: every login by role,
    each role's landing screen: its first own flow that gets past signing in, at its first screen that is not a
    sign-in screen; a variant over another role's flow when it has none; no role reachable: its login screen, a
    screen whose id or title has "log in", "login", "sign in", "signin" or "auth" as a whole word and is not an
    error, reset, sign-up or "after sign in" screen, else the first screen; the owner's free choice of screens and
    roles per app via `PUT /api/p/:project/warm/screens`, kept daemon-side; a pick with no role is signed out when
    a public flow reaches the screen, role `public` asks for signed out and is refused where only a signing-in flow
    reaches it, a role limited to other apps is refused, and a saved pick whose role is gone is dropped with its
    reason). Tables go one per app first (round n opens each app's n-th pick), so every app gets a device before
    any app gets its second; a pick with no free table says how many tables and how many warm screens of the
    warm-up want them, and an app left with no table that way does not fail setup step 5 once another app holds a
    device (the step names it: "Mobile: no free web table"). Before opening, the sessions the same checkout holds for those apps at picks no longer
    chosen end, and a warm-up at the base ends the earlier base warm-up's sessions on another slot (a warm-up
    replaces its own older devices; it never ends a thread's or a run's). A pick missing a sign-in is skipped with "needs a sign-in for <role title>" (also shown on the
    Opens at line and in the dialog's picked list), and one whose flow the warm checkout lacks (not committed) says
    so. A device is held until a run needs the table, its slot is synced again, the daemon stops, or
    devServers.idleMin passes. Warm on send does the same at the fork, no fetch.
    Without warm checkouts the devices warm on the main checkout as it is. `GET /api/p/:project/warm` gives the
    slots (commit, ref, install fingerprint, dev servers, busy, step), the base, the warm screens and the devices.
    The prisma case needs no new `prepare` key: the install fingerprint re-runs `worktree.install`
    when it changes, and detection now appends `prisma generate`.

## Layout at 1280px

```
before  rail 56 | pages nav 248 | canvas 616 (48%)              | panel 360 (tabs cut off)
after   rail 48 | canvas 872 (68%)                               | panel 360, 300–720, saved
        nav: a 248px overlay over the canvas, or pinned at ≥ 1440px
        panel hidden: canvas 1232

top bar 44px:  [≡] Base board ▾   View ▾ (2)            main ▾   Capture ▾   [▣]   (S)
canvas:        zoom and Move/Comment as one cluster, bottom left · ask bar, bottom centre
right panel:   Comments | Threads | Files | Git | Design
               Comments in comment mode:  screen · device / target crumbs / text / tools / attachments / [Send ▾]
               Thread open:  header + station / result strip (before | after, Apply) / conversation
thread page:   rail 48 | one-row header | conversation (main)  or  tries (main) + conversation 420, resizable
```

## Anti-slop rules

Rules against generic, cluttered UI. Every package follows them, and they are added to the Part C design-system rules.

- No card inside a card. A panel section is a heading and rows, not a bordered box in a bordered box.
- No decorative pills, badges or chips. A chip only carries state the user acts on (a thread's state, a filter
  count). Counts that duplicate a list next to them go.
- One primary button per view. Everything else is a secondary button, an icon button or a menu item.
- Text over chrome: a one-line sentence ("Queued #2 for a web table") beats an icon plus a badge plus a tooltip.
- Dense but calm: 13px body, 28px rows, 8px rhythm, no empty hero states taking the main column.
- Icon buttons are 28px, one style, always with a tooltip and an aria-label, in the same order everywhere (Stop,
  Open in T3, ⋯). No emoji anywhere.
- Nothing wraps that should not: paths, branches and titles get one line with an ellipsis and the full text in a
  tooltip.
- Empty states are one line in place, with the one action that fills them.

## API

```
Changed
GET    /api/p/:project/tasks… , SSE task.updated     Task gains station (TaskStation | null)
SSE    task.message                                   now emitted when a thread's latest message changes
POST   /api/p/:project/tasks                          kind "question" accepted
POST   /api/p/:project/pages/:page/git/pull           { mode?, confirm? } → GitActionResult (+ pull, restored, stashKept)
PATCH  /api/p/:project/setup                          { signUp? }
POST   /api/p/:project/comments…                      annotations accept kind ellipse | line and stroke

New (all owner-only, the router's default)
POST   /api/p/:project/tasks/:n/tries/:try/capture-rest     capture the rest of the app into this try
GET    /api/p/:project/warm                                 WarmStatus
POST   /api/p/:project/warm/prepare                         WarmStatus (runs in the background)
PUT    /api/p/:project/warm/screens                         { app, screens: string[] } → WarmStatus
POST   /api/p/:project/pages/:page/git/fix                  { action, output } → Task
POST   /api/p/:project/pages/:page/git/operation            { action: continue|abort|skip, confirm? } → GitActionResult
POST   /api/p/:project/pages/:page/git/resolve              { path, take: ours|theirs } → GitActionResult
POST   /api/p/:project/pages/:page/git/upstream             { upstream } → GitActionResult
GET    /api/tasks/:id/code?path=                            CodeFile, read-only, from the thread's worktree (409 no_checkout)
GET    /api/p/:project/local-env/stack[?fresh=1]            StackStatus (cached 5 s)
GET    /api/local-env/stacks                                StackStatus per project (Tables page)
PUT    /api/p/:project/local-env/adopt                      { composeProject: string | null } → LocalEnvStatus
POST   /api/p/:project/local-env/stop-other                 { composeProject, confirm: true } → LocalEnvStatus
POST   /api/p/:project/local-env/migrate                    { confirm: true } → LocalEnvStatus
POST   /api/p/:project/local-env/cleanup-signups            { confirm: true } → { cleaned, left }
GET    /api/p/:project/db                                   DbInfo (detected engine, target, writable, reason)
GET    /api/p/:project/db/schema                            DbSchema
POST   /api/p/:project/db/query                             { sql, write?, confirm? } → DbResult
GET    /api/p/:project/db/migrations                        DbMigrations
GET    /api/p/:project/onboarding                           Onboarding
POST   /api/p/:project/onboarding/run                       { from? } → Onboarding
POST   /api/p/:project/onboarding/skip                      { step } → Onboarding
SSE    localenv.changed                                     { projectId } after up/down/adopt, and on a 30 s poll while watched
```

No DB migration. New settings: `t3.captureScope`. New config keys: `localEnv.cleanup`, `localEnv.migrate`. New
task kind and prompt: `question`. New task state: `answered`.

## Contracts between packages

The packages are built at the same time in one tree, so these shapes are fixed now. The owner of each writes it
first, as a stub if needed, so the others typecheck against it.

```ts
// src/shared/station.ts (E4)
export type StationPhase = "starting" | "working" | "queued" | "preparing" | "capturing" | "ready" | "failed" | "idle";
export interface TaskStation {
  phase: StationPhase;
  text: string;                                  // the one line to show, e.g. "Queued #2 for a web table"
  since: number | null;                          // ms epoch the phase began (for "· 4m")
  table: { id: string; name: string } | null;
  queuePosition: number | null;
  warm: { slot: number; ready: boolean; step: string | null } | null;
  localEnv: "up" | "down" | "off";
  action: "start-local-env" | null;              // the one button the line may offer
}
export interface WarmStatus { slots: { slot: number; path: string; sha: string | null; installKey: string | null;
  devServers: { name: string; port: number; state: "up" | "starting" | "down" }[]; busy: boolean; ready: boolean }[] }
// src/shared/types.ts (E4): Task.station?: TaskStation | null; TaskKind + "question"; TaskState + "answered";
//   ThreadInfo.activity?: string | null; Settings.t3.captureScope: "screen" | "app".
// src/core/context.ts (E4): LaunchArgs.checkoutPath?: string (internal: run in this directory, no new worktree);
//   RunnerService.prewarm(input: { projectId; sha?: string; app?: string }): Promise<void>;
//   RunnerService.warmStatus(projectId): WarmStatus; CaptureRequest.stopAtScreens?: Id[].

// web/src/router.ts (E1): BoardQuery + review?: number | null, codetask?: string | null;
//   SetupSection + "start" (first) and "database" (after "local-env"); paths.thread(project, n);
//   back(fallback) uses the history index.
// web/src/ui/useResizable.ts (E1): usePanelWidth(key: "panel" | "nav" | "task-side") → [width, set, reset];
//   <ResizeHandle target="panel" | "nav" | "task-side" side="left" | "right" />.

// web/src/board/ThreadsPanel.tsx (E3): export function ThreadsPanel(props) — TasksPanel's props today, plus
//   onReview?: (n: number) => void. Created first by copying TasksPanel and TaskDetail out of Sidebar.tsx.
// web/src/task/Station.tsx (E3): <StationLine task={Task} compact? />, <WorkingDot task={Task} />.
// web/src/task/ReviewOverlay.tsx (E3): <ReviewOverlay project={slug} n={number} onClose={() => void} />.

// web/src/code/store.ts (E5): openCode({ path, line?, name?, locate?, task?: Id }) — task opens the thread's worktree.
// web/src/ui/code.tsx (E5): UnifiedDiff gains onOpenFile?: (path: string, line?: number) => void.

// web/src/setup/EnvChip.tsx (E6): <EnvChip project={slug} compact? />.
// web/src/setup/OnboardingStrip.tsx (E6): <OnboardingStrip project={slug} /> (renders null when done).
// src/shared/localenv.ts (E6): StackStatus, DbInfo, DbSchema, DbResult, DbMigrations (or src/shared/db.ts).
// src/shared/onboarding.ts (E6): Onboarding = { steps: { id, state, reason, startedAt, finishedAt, taskId, estimateSec }[] }.
```

## Safety model

- Every new route is owner-only. Guests see no station line beyond the state chip, no env chip, no DB tools.
- Questions run read-only (approval-required runtime, a prompt that forbids edits, no worktree, no capture).
- A warm-up leases only tables free at the time, ends its session at once for any run that needs the table, and
  never starts Docker unless the local env is used for captures.
- Git: merge, rebase, abort and stop-other need `confirm: true` in the daemon (`confirm_required`). Stashes are
  popped by sha. Fix with AI never force-pushes, resets hard or drops a stash without asking; it respects
  `checkout_busy`.
- DB: only local targets; read-only by default; writes need the switch and a confirm per run; argv only, SQL on
  stdin, 15 s statement timeout, result caps.
- Sign-up: passwords generated by the daemon, redacted, never in prompts; refused on production data without a
  local env in use; deletion only through the owner's cleanup command.
- New fields in localenv.json (`adopted`) and setup.json (`signUp`, onboarding skips) are added to their parsers,
  or the next save drops them. Old files read as before (missing means off).

## Deferred, and why

- **Dev-server error lines next to a flow failure** (a dev server's 403): useful, but it means joining log
  windows to flow steps; the station line already shows a start failure's cause. Next part.
- **Per-thread Docker stacks** (one stack per table): impossible while apps pin `container_name`. One stack per
  project stays.
- **Opening a file as it was at a commit or in a stash**: needs a blob route. The buttons open the current file and
  say so.
- **A live browser held at the screen during the turn**: decision 6.

## Open questions

1. Send to T3 by default costs agent time on every owner comment. Is ⇧⌘↵ for *Comment only* enough, or do you want
   a setting?
2. Should `t3.captureScope` default to `screen`? It is faster, but a whole-app capture caught incidental
   regressions at turn end; now they are caught at Apply's verify or with *Check other screens*.
3. Fresh sign-up addresses: plus-addressing on a domain the owner controls, or a `vibeboard.test` domain read through mailpit?
   Some apps reject `+` in emails.
4. Should `/threads/:n` become the canonical URL (with `/tasks/:n` the alias), or only an alias for now?
5. Unpinned pages nav below 1440px: should the nav float, or stay pinned and narrower?
