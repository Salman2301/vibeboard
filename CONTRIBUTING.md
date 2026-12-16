# Contributing

Thanks for helping with vibeboard. Issues and pull requests are welcome.

## Set up

```sh
pnpm install
pnpm exec playwright install chromium
```

Node.js 22.18 or newer runs the TypeScript sources directly. There is no build step for the daemon.

## Before you open a pull request

```sh
pnpm typecheck
pnpm test        # unit tests
pnpm build       # the web app
pnpm test:e2e    # vibeboard's own flows (see the README), when you change the web app
```

- Keep each pull request to one change, and add or update a test for it.
- Using a coding agent? Point it at [`AGENTS.md`](AGENTS.md) (layout, conventions, gotchas).
- Read [`docs/DESIGN.md`](docs/DESIGN.md) before a larger change, and open an issue first to talk it through.
- Try the app without touching your real data: set `VIBEBOARD_HOME` to a temporary folder.

By contributing you agree that your contribution is licensed under the Apache License 2.0.
