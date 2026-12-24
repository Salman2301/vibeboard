# AGENTS.md

Notes for coding agents (Claude Code, Codex, T3 Code threads and the like) working in this repository. People
should start with [README.md](README.md) and [CONTRIBUTING.md](CONTRIBUTING.md); the full design is in
[docs/DESIGN.md](docs/DESIGN.md).

## What vibeboard is

A local daemon plus a React web app. For each registered git repository ("project") it runs the project's e2e
flows (Playwright for web, Maestro for iOS and Android), lays every screenshot out as a board of user flows, and
ties each screenshot to the git state it was taken at. A comment pinned on a screen becomes a
[T3 Code](https://t3.codes) thread; when the thread's turn ends, the flows run again from its checkout and the
result shows as a *try* next to the screen. Everything the app can do is also exposed over MCP.

Words used throughout the code (see the Nouns table in `docs/DESIGN.md`): project, app, flow, screen, shot,
version, run, station, table, try, guest.

## Layout

| Path | What is there |
| --- | --- |
| `bin/vibeboard.mjs` | CLI entry: runs `src/cli/main.ts` with Node's type stripping |
| `src/core/` | The seams: `context.ts` (the `Ctx` and every service interface), `db.ts` + `schema.sql` (SQLite via `node:sqlite`), event bus, logger, small utils |
| `src/daemon/` | HTTP server, router, owner vs guest access (`viewer.ts`), SSE, static files |
| `src/board/` | Projects, git state, the board (lanes, screens, versions), board items, design tab, element maps |
| `src/runner/` | Runs flows: queue, tables, dev servers, Playwright and Maestro runners, stations and warm sessions, log redaction |
| `src/tasks/`, `src/t3/` | Comment → T3 thread → try → apply; the T3 Code client (RPC, wire types) |
| `src/design/` | The design canvas: frames on disk, the AI designer and build threads |
| `src/comments/` | Comments, pins, mentions, attachments, visibility |
| `src/pages/` | Branch/page lenses, the Git panel, code view, worktrees |
| `src/setup/`, `src/localenv/` | Project setup and onboarding; local databases and services (Docker) |
| `src/share/` | Guest links and tunnels (zrok, cloudflared, Tailscale) |
| `src/mcp/` | The MCP server (HTTP and stdio) and `vibeboard mcp install` |
| `src/platform/` | Settings, credentials, exec helpers, notifications, version |
| `src/shared/` | Types and pure helpers shared by the daemon and the web app (no Node imports) |
| `src/cli/` | The `vibeboard` commands (`serve`, `init`, `capture`, `doctor`, `share`, ...) |
| `native/pixels/` | Decoding, comparing and scaling screenshots, in Rust. `build.sh` compiles it into `src/board/pixels.wasm`, which is checked in: Rust is only needed to change it |
| `web/` | The React board app (Vite). Built into `web/dist`, which the daemon serves |
| `test/unit/` | Unit tests, mirroring `src/` folders. `test/helpers/` has the shared scaffolding |
| `test/fake-t3/` | Recorded T3 Code responses used by the T3 tests |
| `e2e/` | vibeboard's own Playwright flows (vibeboard is a project on its own board) and the seeded instance in `e2e/fixture/` |
| `examples/demo-web/` | The demo app: Home's "Try the demo project", tests and the e2e seed |
| `docs/` | `DESIGN.md`, plans and notes |

Each module (`src/<module>/index.ts`) implements one service from `src/core/context.ts`, registers its HTTP
routes and MCP tools in `init`, and reaches other modules only through `ctx.services`. Keep it that way: do
not import another module's internals across that seam.

## Build, test, run

Node.js 22.18 or newer (CI uses 24) and pnpm 9 (pinned in `package.json`).

```sh
pnpm install
pnpm exec playwright install chromium   # some unit tests and every web capture need it
pnpm typecheck      # tsc for the daemon + tests, the web app and the e2e flows
pnpm test           # unit tests (node:test), serially; takes several minutes
pnpm build          # web app into web/dist
pnpm dev            # daemon in watch mode;  pnpm dev:web for the Vite dev server
pnpm test:e2e       # vibeboard's own flows against a seeded, isolated instance (see README)
```

- One test file: `node --test test/unit/runner/redact.test.ts`. Filter by name with `--test-name-pattern`.
- There is no build step for the daemon: Node runs the `.ts` sources directly with type stripping.
- CI (`.github/workflows/ci.yml`) runs install, typecheck, build and the unit tests on Ubuntu for every PR.
  Run the same before you push.
- To run the app without touching real data, set `VIBEBOARD_HOME` to a temporary folder. The default home is
  `~/.vibeboard`; the daemon listens on `127.0.0.1:4747`.

## Conventions

- **TypeScript that Node can strip.** `erasableSyntaxOnly` is on: no `enum`, no `namespace`, no parameter
  properties. Imports use the `.ts` extension and `import type` for types (`verbatimModuleSyntax`).
- **ESM only**, Node built-ins with the `node:` prefix. Prefer the standard library over new dependencies;
  the daemon's runtime dependencies are few on purpose.
- **Comments say what the code cannot.** A short header says what a file is for; doc comments on exported
  functions say what they return or guarantee, not how. Comment invariants and non-obvious reasons. Do not
  restate a name or a signature, list a file's functions, cite plan steps or decision numbers, or draw banner
  lines. If a comment only explains a name, rename instead.
- **Tests** use `node:test` and `node:assert/strict`. Test names are sentences describing the behaviour. Use
  `createTestCtx()` / `createTempRepo()` from `test/helpers/ctx.ts` and `isolateGit()` from
  `test/helpers/git.ts`; never touch the real `~/.vibeboard` or a real repo. Add or update a test with every
  change.
- **Git safety is a product rule** (DESIGN.md, principle 4): code that runs on its own never touches a user's
  index, working tree or branches. It uses plumbing (`commit-tree`, `update-ref` with compare-and-swap,
  `merge-tree --write-tree`) and fast-forward-only merges. Real porcelain commands run only for an explicit
  owner action, never forced unless asked, never with `--no-verify`.
- **Everything is MCP.** A new capability a person can use in the app should also be an MCP tool or resource.
- **Guests are untrusted.** Anything reachable through a tunnel is guest access unless it carries the owner's
  token or session. Guest-facing text goes through `scrubPaths`; secrets in run logs go through `Redactor`.
- UI copy and docs use short, plain sentences.

## Gotchas

- The unit suite runs with `--test-concurrency=1` because many tests make real git repos, start processes and
  bind ports. Some take seconds each; do not lower the timeouts in `package.json`.
- Tests that capture web screens need Playwright Chromium installed.
- `src/shared/` is imported by the web app too: keep it free of Node-only imports.
- The SQLite schema: `src/core/schema.sql` always holds the latest shape for new databases, and a numbered entry
  in `MIGRATIONS` (`src/core/db.ts`) alters existing ones. A schema change needs both, so old databases keep
  loading. (`src/localenv/migrations.ts` is unrelated: it counts the *user's app's* migrations.)
- The e2e instance (`e2e/fixture/serve.mjs`) keeps the web build and daemon code it started with. After changing
  `web/` or `src/`, stop it before the next capture.
- `vibeboard.config.json` at the root is vibeboard's own project config (its e2e flows), not an example.
- Captured screenshots must stay deterministic: e2e flows paint over SHAs, paths and times before a `shot()`.
- The CSP in `src/daemon/static.ts` allows the inline theme script in `web/index.html` by its SHA-256 hash. Change
  the script and you must update the hash.
- Guests see projections of tasks, runs and comments (`forViewer`, `runForGuest`). A new field must be projected
  in the REST routes and in the SSE stream (`src/daemon/sse.ts`) alike, or it leaks to guests.
- `src/board/pixels.wasm` is built from `native/pixels/`. Change the Rust only with the `wasm32-unknown-unknown`
  target installed, and commit the rebuilt `.wasm` with it.

## Pull requests

One change per PR, with its test. Run `pnpm typecheck && pnpm test && pnpm build` first. Contributions are
licensed under Apache-2.0 (see `CONTRIBUTING.md`). Report security issues privately (see `SECURITY.md`).
