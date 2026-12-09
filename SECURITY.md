# Security

vibeboard runs a local daemon that can start processes, change git checkouts and, when you share a board,
take requests through a public tunnel. Please report anything that lets a guest or another site do more than
the owner allowed.

## Reporting a vulnerability

Report it privately through GitHub: **Security → Report a vulnerability** on
[Salman2301/vibeboard](https://github.com/Salman2301/vibeboard/security/advisories/new). Do not open a public
issue for it. You will get an answer within a week.

## Scope

- Owner vs guest access: loopback is the owner, anything through a tunnel is a guest unless it carries the MCP
  bearer token or an owner session (`src/daemon/viewer.ts`, `src/daemon/router.ts`).
- Guest links and share tunnels (`src/share/`).
- Cross-site requests to the daemon on `127.0.0.1` (the CSRF guard in `src/daemon/server.ts`).
- Secrets kept in `~/.vibeboard/credentials.json` (T3 session, passcode hash, MCP token).
