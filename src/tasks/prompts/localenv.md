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
2. Add a compose file (`compose.yaml` at the repo root, or extend the one that exists) with those services, pinned image versions, healthchecks, named volumes and ports that are unlikely to clash (for example Postgres on 54329). When the project uses the Supabase CLI, keep `supabase start` instead of copying its containers.
3. Add a seed script that creates the schema (run the project's migrations) and one test account per signed-in role below, with fixed local-only emails like `<role>@local.test` and passwords read from env vars (for example `SEED_ADMIN_PASSWORD`) whose local-only defaults are in `.env.local.example`. The script must never print a password. Make it safe to run twice. Wire it as a package script (for example `db:seed`) when the project has a package.json.
4. Add `.env.local.example` with every variable the app needs to talk to the local stack (localhost URLs, local keys), with comments. Do not create or edit a real `.env` file.
5. Add a `localEnv` section to vibeboard.config.json:
   `"localEnv": { "compose": ["compose.yaml"], "up": "…", "down": "…", "seed": "…", "env": { "DATABASE_URL": "postgres://…@localhost:54329/app" }, "enabled": false }`
   `env` is merged into the dev servers and flows of captures while the local environment is in use; keep `enabled` false (the owner turns it on in Setup → Local environment).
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
