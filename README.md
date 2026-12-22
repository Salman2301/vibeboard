<!-- The film. Safari (and every browser on an iPhone) gets its own file, because its image decoder needs a keyframe
     every few frames. Only Safari accepts type="video/mp4" inside a picture; both files are AVIF images. -->
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/hero/vibeboard-still.webp">
  <source type="video/mp4" srcset="docs/images/hero/vibeboard-safari.avif">
  <source type="image/avif" srcset="docs/images/hero/vibeboard.avif">
  <img src="docs/images/hero/vibeboard-still.webp" width="100%" alt="Vibeboard. Every screen of your app, one board. A lime dot bounces over a wall of app screens and spells out: See it. Say it. Ship it.">
</picture>

# Vibeboard

**Every screen of your app on one board, kept current by your e2e flows and tied to git. Pin a comment on a
screen and a coding agent changes it.**

Vibeboard runs your end-to-end flows (Playwright for web, Maestro for iOS and Android), lays every screenshot out as a board
of user flows, and ties each one to the commit it came from. A comment pinned on a screenshot becomes a
[T3 Code](https://t3.codes) thread that changes the code. When the agent's turn ends, the flows run again from its
checkout and the result appears as a *try* next to the screen. You compare the tries, apply the one you like, and
Vibeboard lands it on the branch the screenshot came from.

**A one-minute walkthrough**, on real open-source apps:

https://github.com/user-attachments/assets/bfef3a1b-12c5-4966-8dfe-939e76d8b52e

| | |
| --- | --- |
| ![The ProShop board: its home and product pages as screenshots in user-flow lanes](docs/images/showcase/board-proshop.png) | ![A try: the screens Claude built, next to its thread](docs/images/showcase/try.png) |
| **The board.** One lane per flow, one card per screen. | **A try.** What the agent built, captured from its checkout. |
| ![One screen with the steps its flow took to get there](docs/images/showcase/screen-viewer.png) | ![The design canvas with three frames, each marked Try ready](docs/images/showcase/design-canvas.png) |
| **A screen.** Every version, and how the flow got there. | **The canvas.** Design a screen, then build it. |

## The idea, in simple terms

Think of a wall with a printout of every screen of your app, in the order a person sees them. Vibeboard is that
wall, and it keeps itself up to date.

1. **See.** Your app's e2e tests click through it like a person would. Vibeboard takes a picture at each step and
   pins them up as a board: one row per user flow, one card per screen.
2. **Point.** You want something changed, so you pin a comment on the screen, like you would on a printout: "make
   this button bigger".
3. **Change.** The comment goes to a coding agent (through T3 Code). It edits the code in its own copy of the repo.
4. **Check.** When it is done, Vibeboard runs the tests again and shows the new picture next to the old one.
5. **Keep.** If you like it, click **Apply** and it lands on your branch. If not, reply to the agent or throw the
   try away. Your own working copy is never touched until you say so.

You can also start from nothing. The **Canvas** is a design page: draw screens or ask the AI to design them, then
**Build** turns the design into real code in the app, and the built screen shows up on the board next to its
design.

## Quick start

You need Node.js 22.18 or newer, pnpm and git.

```sh
git clone https://github.com/Salman2301/vibeboard.git
cd vibeboard
pnpm install
pnpm build                              # the web app, into web/dist
pnpm exec playwright install chromium   # the browser for web captures
npm install -g .                        # puts `vibeboard` on your PATH (a link to this checkout)
vibeboard serve                         # starts vibeboard on http://127.0.0.1:4747 and opens it
```

On the empty Home page, **Try the demo project** adds a small demo app and captures its screens in a few seconds.
To add your own app, click **Add your first project** and give the path of a git repository, or run
`vibeboard init` inside the repository. Vibeboard finds the apps and e2e flows and proposes a
`vibeboard.config.json`; nothing is written until you confirm it. If the repository has flows, its board opens
while they capture. If it has none yet, its setup page opens instead.

`vibeboard doctor` checks what is installed and says how to fix what is missing. The CLI runs from this checkout,
so keep the checkout where it is.

## Connect T3 Code

Comments turn into code changes through [T3 Code](https://t3.codes), which runs the coding agents. Without it the
board, captures, comments and guest links all work; a comment just stays a comment.

1. Start T3 Code on the same machine. Vibeboard looks for it at `http://127.0.0.1:3773`.
2. Pair them: run the command Vibeboard shows on Home (or under Settings → Overview → T3 connection),

   ```sh
   t3 pair --scope orchestration:read --scope orchestration:operate --scope source-control:write --label vibeboard
   ```

   and paste the token it prints. The token is kept in `~/.vibeboard/credentials.json` (mode 0600).

## Add an app you didn't write

Vibeboard works on an existing repository, for example a starter template cloned from GitHub. **Add project** can
clone one for you: pick one of the tested templates (Remix, Next.js, React Router, SvelteKit, Express, Django, on
Postgres, SQLite or MongoDB), or paste any GitHub URL, `owner/repo` or git URL. Someone else's repository becomes
the clone's `upstream` remote, not `origin`, so Vibeboard never pushes to it; one you can push to stays `origin`.
`vibeboard init <url>` and the MCP tools `list_templates` and `add_project` with `repo` do the same.

The **Get started** page of a new project walks through five steps, and each one is a T3 thread or a button you
can watch:

1. **Read the repo.** A read-only thread finds the roles, routes, branches and where test accounts come from, and
   proposes the project setup. You review it before anything is saved.
2. **Explore the pages.** A thread writes e2e flows for the pages it found, and the board fills as they capture.
3. **Local services.** **Start** runs the app's database and services with Docker. A repo with a compose file or
   a Supabase project uses that. A repo that only uses Postgres (no compose file) gets Vibeboard's own Postgres
   container, and its URL goes to the captures; nothing is written to the repo. **Set up with AI** asks a thread
   for a full local stack (compose file, seed script, local env values) as a try you review.
4. **Sign-ins and test data.** The seed creates one test account per role, and you save the sign-ins.
5. **Warm table.** Vibeboard keeps a checkout ready with dependencies installed and dev servers running, so later
   changes capture in seconds.

If a dev server fails to start because the app needs a secret (an `AUTH_SECRET`, a payments key), the error names
the variable. Set a local value in `localEnv.env` in `vibeboard.config.json`, or ask the agent to.

## How it works

- **Projects** are git repositories with a `vibeboard.config.json` that lists the apps, their flows and the dev
  servers the flows need.
- **Flows** are your own Playwright specs and Maestro flows. Each screenshot becomes a screen on the board, along
  with the git state it was taken at, and each flow becomes a lane.
- **Comments** pinned on a screen go to T3 Code as threads, with the screenshot and the pinned element.
- **Tries.** When a thread's turn ends, Vibeboard runs the flows again from the thread's checkout and shows the
  new screenshots next to the old ones. **Apply** lands the try on the branch the screenshot came from.
- **Stations.** A thread does not get a fresh worktree. It works in one of the project's stations: a few
  checkouts Vibeboard keeps, with `node_modules`, the build caches and the dev servers still there from the last
  thread. When a thread is applied, discarded or parked, its station takes the next one.
- **Canvas.** Each project has a design canvas: frames for screens, shapes, text and icons, and an AI bar that
  designs screens for you. **Build** sends a design to a T3 thread that writes the real screens, and
  **Compare** puts the built screenshot next to the design.
- **Guests.** A guest link shares a board through a tunnel (zrok, cloudflared or Tailscale Funnel). Guests view
  or comment, as their link allows, and the owner approves what goes to T3.
- **Agents.** `vibeboard mcp install` registers Vibeboard's MCP server with Claude Code, Codex and Claude Desktop,
  so agents can capture screens, read the board and answer comments.

[`docs/DESIGN.md`](docs/DESIGN.md) has the full design.

## Requirements

| For | You need |
| --- | --- |
| Vibeboard itself | Node.js 22.18 or newer, pnpm, git |
| Web captures | Playwright Chromium (`pnpm exec playwright install chromium`) |
| iOS captures | macOS with Xcode's iOS simulators, Maestro and Java 17 |
| Android captures | The Android SDK (platform-tools, emulator, cmdline-tools and a system image), Maestro and Java 17 |
| Comments that change code | [T3 Code](https://t3.codes), paired with Vibeboard |
| Sharing with guests (optional) | zrok, cloudflared or Tailscale |
| Local databases and services (optional) | Docker |

Vibeboard is developed on macOS; the test suite also runs on Linux in CI.

### Android

An app with `"platform": "android"` runs its Maestro flows on Android emulators. Vibeboard finds the SDK through
`ANDROID_HOME` (or `ANDROID_SDK_ROOT`, or the SDK folder Android Studio uses) and creates its own emulators,
`vibeboard-android-1`… (AVDs), each on a console port of its own. `vibeboard doctor` checks the SDK.

- **Set up the SDK once:** `sdkmanager "platform-tools" "emulator" "cmdline-tools;latest" "system-images;android-35;google_apis;arm64-v8a"`
  (use `x86_64` instead of `arm64-v8a` on an Intel or AMD machine).
- **The app:** `appId` is the Android package name. `build.app.path` points at a debug `.apk` (or a folder with
  a base APK and its splits); `build.app.fromSimulator` can name a running emulator (AVD name or adb serial) to
  copy the installed app from.
- **Dev servers:** the emulator reaches Metro and every dev server at `localhost`, as a simulator does (`adb reverse`).
- **Status bar:** demo mode pins it at 9:41 with a full battery, and animations are off, so neither makes a new version.
- **Emulator options:** `tables.deviceType` is an avdmanager device profile (`pixel_9`), `tables.runtime` a system
  image. An emulator gets no window on Linux without a display; `VIBEBOARD_EMULATOR_HEADLESS=1` (or `0`) decides.
- On a Mac, `vibeboard init` sets a mobile app to iOS; set `"platform": "android"` to capture it on Android. The same
  Maestro flows run on both.

## CLI

| Command | What it does |
| --- | --- |
| `vibeboard serve` | Run the daemon and open the app (`--port`, `--no-open`) |
| `vibeboard init [path or URL]` | Add a repo as a project (a URL is cloned first) and start capturing its flows |
| `vibeboard capture` | Run the flows and print the screenshots |
| `vibeboard projects` | List projects with a summary |
| `vibeboard doctor` | Check the requirements and say how to fix what is missing |
| `vibeboard mcp install` | Register the MCP server with your coding agents |
| `vibeboard share` | Start, stop or show the sharing tunnel |

`vibeboard --help` lists every command, and `vibeboard <command> --help` shows its options.

## Your data

Vibeboard keeps its data (projects, screenshots, comments, settings, credentials) in `~/.vibeboard`. Set
`VIBEBOARD_HOME` to use another folder, for example a temporary one to try Vibeboard without touching your
data. The daemon listens on `127.0.0.1` only: guests reach a board only through a tunnel you start and a guest
link you create. Vibeboard sends no telemetry.

## Development

```sh
pnpm dev            # daemon with watch mode
pnpm dev:web        # Vite dev server for the web app (proxies to the daemon)
pnpm typecheck      # daemon, web and the e2e flows
pnpm test           # unit tests
pnpm test:e2e       # vibeboard's own Playwright flows, against a seeded instance (below)
pnpm build          # production web bundle into web/dist
```

[`CONTRIBUTING.md`](CONTRIBUTING.md) says what to run before a pull request. [`AGENTS.md`](AGENTS.md) is the
same ground for coding agents: layout, conventions and gotchas.

### Vibeboard's own e2e flows

Vibeboard is a project on its own board. `vibeboard.config.json` at the repo root has one app, `web` ("Board"):
its flows are the Playwright specs in `e2e/`, and its service is a seeded, isolated Vibeboard instance.
`vibeboard init` in the main checkout uses that config as it is. A capture then runs the flows, and every
`shot()` in them becomes a screen on the board.

`node e2e/fixture/serve.mjs --port <port>` starts the instance. It makes a temp folder
`<tmp>/vibeboard-e2e-<port>/` with its own `VIBEBOARD_HOME` (never `~/.vibeboard`), builds `web/` into
`node_modules/.cache` (never `web/dist`), and seeds a "Pulse" project from `examples/demo-web`. The seed has two
captures, comments, board items, annotations and a guest link; `e2e/fixture/seed-data.json` lists them.
`/api/health` answers once seeding is done (about 12 s). T3 points at a dead address, so the instance never pairs
with T3, opens a tunnel or registers MCP clients. Stop it with Ctrl-C or SIGTERM, which removes the temp folder.

```sh
pnpm test:e2e                                    # starts an instance on 4810 (or reuses one there), runs every flow
node e2e/fixture/serve.mjs --port 4820           # or keep one running, and in another terminal:
VIBEBOARD_BASE_URL=http://127.0.0.1:4820 pnpm exec playwright test -c e2e/playwright.config.ts e2e/board.spec.ts
```

Writing a flow:

- Start the spec with `// vibeboard: <Lane title>`. The lane takes the title of the spec's first `test()`, so
  give that test the same title.
- Take a screen with `shot(page, testInfo, "<screen-id>")` from `e2e/vibeboard.ts`. Screen ids are unique across
  all specs.
- The board labels each screen with the last string literal in a `getBy*`, `click`, `fill` or `goto` before its
  `shot()`. Use string literals for the action that leads to the shot and regexes for checks.
- The browser here is the owner. `e2e/vibeboard.ts` has helpers that open pages (`openHome`, `openBoard`,
  `openScreen`), wait for the board, call the API, and open guest or remote browsers. They also freeze the clock,
  so seeded times always read "3 hr. ago".
- A flow that changes data puts it back, so the other flows still see the seed in any order.
- Paint over values that change between runs before a shot: `paintOverSeedValues` (commit SHAs, fixture paths),
  `paintOverTimesSince` (times of what the flow made) and `paintOver`. Two fresh instances then give the same shots.

Between captures Vibeboard keeps the instance running, as it does any dev server (the idle minutes are under
Settings → Tables → Dev servers). The instance keeps the web build and daemon code it started with. After you
change `web/` or `src/`, stop it on the Stations page (Dev servers, Stop) before the next capture.

## Layout

- `src/` daemon, CLI, runner (flow execution), T3 integration, tasks, MCP server
- `web/` React board app
- `test/` unit and integration tests
- `e2e/` Vibeboard's own Playwright flows, their helpers (`vibeboard.ts`) and the seeded instance (`fixture/`)
- `examples/demo-web/` the demo app: Home's "Try the demo project", the tests and the e2e seed
- `brand/` logo and icon assets
- `docs/` design notes and plans

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Keep the NOTICE file and the attribution in it
when you redistribute Vibeboard or a derivative of it.
