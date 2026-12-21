Set up a local environment for {{project.name}}

Everything the app needs besides its own code (database, auth, storage, queues, email catcher) should run on this machine with Docker, so vibeboard's captures never depend on production.

Work in your task worktree only. This is a normal try: the owner reviews it on the board and applies it. Never touch production: do not read or use production URLs, keys or databases, do not run anything against them, and do not copy real secrets into files. Local defaults only (postgres/postgres and the like).

What vibeboard found in the repo:
{{#each found}}- {{this.text}}
{{else}}- Nothing yet: no compose file, Supabase project or database script.
{{/each}}{{#if docker}}
Docker on this machine: {{docker}}
{{/if}}
Do this:
1. Read how the app reaches its backing services (env files and their examples, the database client, auth setup, ORM config, Supabase, Firebase emulators, Redis, S3, SMTP). List what it needs.
2. Add a compose file (`compose.yaml` at the repo root, or extend the one that exists) with those services, pinned image versions, healthchecks, named volumes and host ports from {{portBase}} up ({{portBase}} for the database, {{portBase1}} for the next service, and so on): no other project here uses them and they are free now. When the project uses the Supabase CLI, keep `supabase start` instead of copying its containers.
3. Add a seed script that creates the schema (run the project's migrations) and one test account per signed-in role below, with fixed local-only emails `<role>@vibeboard.test` (the domain vibeboard's Sign-ins and auto-seed use, so the owner saves exactly these accounts) and passwords read from env vars (for example `SEED_ADMIN_PASSWORD`). vibeboard runs the seed in the project folder with only `localEnv.env` (no `.env` file is loaded), so put those passwords' local-only defaults in `localEnv.env` too, and mirror them in `.env.local.example` for people. The script must never print a password. Make it safe to run twice. Wire it as a package script (for example `db:seed`) when the project has a package.json.
4. Add `.env.local.example` with every variable the app needs to talk to the local stack (localhost URLs, local keys), with comments. Do not create or edit a real `.env` file.
5. Add a `localEnv` section to vibeboard.config.json in your worktree (that copy comes back in the try; never edit the owner's checkout outside your worktree):
   `"localEnv": { "compose": ["compose.yaml"], "up": "…", "down": "…", "seed": "…", "env": { "DATABASE_URL": "postgres://…@localhost:{{portBase}}/app" }, "enabled": false }`
   `env` is merged into the dev servers and flows of captures while the local environment is in use; keep `enabled` false (the owner turns it on in Setup → Local environment).
   Put every variable the app needs to boot in `env` with a local-only value: the database URL, and app secrets like a session or JWT secret (any fixed local string). Third-party keys (payments, email, analytics) get obvious test placeholders; when code throws at import time without a real key, make the seed and the pages the flows visit work without calling that service.
When you edit an existing file (package.json, a compose file), keep its line endings (CRLF stays CRLF) and its indentation, and change only the lines you need: the owner reviews the try as a diff.
6. Check what you can without starting long-running services yourself: `docker compose config` validates the compose file{{#if typecheck}}; typecheck with `{{typecheck}}`{{/if}}. Do not leave containers running.
{{#if roles}}
Signed-in roles (one test account each):
{{#each roles}}- {{this.title}} ({{this.id}}){{#if this.description}}: {{this.description}}{{/if}}{{#if this.signIn}}. Signs in with {{this.signIn}}{{/if}}{{#if this.accountHint}}. Accounts today: {{this.accountHint}}{{/if}}
{{/each}}{{else}}
The setup names no signed-in roles yet: seed one ordinary user and say so.
{{/if}}{{#if productionData}}
The project setup says the app normally runs against production data. Everything you add must only ever reach the local stack.
{{/if}}
Finish with what you added, the commands to start, seed and stop it, and anything the owner has to do by hand (an image that needs a login, a service with no local version). Never print a password, and never commit one other than the local-only defaults in `.env.local.example`.
