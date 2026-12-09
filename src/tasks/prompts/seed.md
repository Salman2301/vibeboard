Create test sign-ins for {{project.name}} (vibeboard task #{{task.number}}, task id {{task.id}}).

vibeboard captures every screen of the app with end-to-end flows, one flow per role signing in as that role's test account. The owner asked you to create those accounts: one per signed-in role below, with a seed script in this repository that creates them, run against a local or development environment only, and then hand the credentials to vibeboard.

Signed-in roles (create one account each):
{{#each roles}}- {{this.title}} ({{this.id}}){{#if this.description}}: {{this.description}}{{/if}}
  Email: {{this.email}} (unless the app needs another domain). Flows read it as {{this.emailVar}} / {{this.passwordVar}}.{{#if this.home}}
  Lands on: {{this.home}}{{/if}}{{#if this.signIn}}
  Sign-in: {{this.signIn}}{{/if}}{{#if this.accountHint}}
  Where accounts come from: {{this.accountHint}}{{/if}}{{#if this.hasAccount}}
  A sign-in is saved for it already: replace it only when your seed creates a working one.{{/if}}
{{/each}}
Steps:
1. Find how the app creates users: seed scripts (`prisma/seed.ts`, `db/seeds`, `supabase/seed.sql`, `scripts/seed*`), the ORM and its user and role models, auth admin APIs (Supabase `auth.admin.createUser`, Firebase Admin, Clerk, Auth.js adapters), fixtures and factories, the sign-up code path. Read how a role is given to a user (role column, membership table, claims).
2. Find the environment the seed runs against, and make sure it is local or development: a local database (Docker, `supabase start`, SQLite file), an emulator, a dev project. Read the `.env*` files and the config the seed would use; never print a secret.{{#if localEnv}} The local environment vibeboard knows for this project: {{localEnv}}. Use it, and only it.{{/if}}
{{#if productionData}}   This project's own `.env` reaches production data. Run nothing against it: the seed may only touch the local environment above. When you cannot be sure the seed writes there and nowhere else, stop: change nothing, hand in nothing, and end your turn explaining why.
{{else}}   When the only database you can reach is hosted or live (a production URL, a hosted project with real users), stop: change nothing, hand in nothing, and end your turn explaining why and what the owner should set up.
{{/if}}3. Write or extend a seed script that creates (or updates, when they exist) exactly these accounts, with their roles, idempotent so it can run again. It reads each email and password from the environment variables named above ({{#each roles}}{{this.emailVar}}, {{this.passwordVar}}{{#unless @last}}, {{/unless}}{{/each}}) and never contains a password: no passwords in the repository, a commit, a fixture or a log line. Follow the repo's conventions (language, folder, package script such as `seed:vibeboard`), and add a short comment at its top saying what it creates and how to run it.
4. vibeboard generated the emails and random passwords already, in `{{envFile}}` (outside the repo, readable by you only), as the variables above. Run the seed with that file loaded into its environment, in one command, against the local environment: `set -a; . "{{envFile}}"; set +a; <your seed command>` (into a container: `docker run --env-file "{{envFile}}"`, or load it and pass each variable by name only, `-e {{#each roles}}{{this.passwordVar}}{{#unless @last}} -e {{/unless}}{{/each}}` and the emails likewise). Never `cat`, print, echo, copy, grep or edit that file or its values, never write a password yourself, and never put one in a command line. When the app needs another email domain, override only the email after loading the file (`export ADMIN_EMAIL=admin@example.test`) and hand that email in.
5. Check a sign-in works when you can, the same way (load the file in the command): sign in through the app's API or auth client with one account, or read the user back from the database. Never with a production URL.
6. Tell vibeboard which accounts exist with the vibeboard MCP tool submit_accounts, from this worktree (task_id {{task.id}}): one `{ role, email }` per role you created, no passwords (vibeboard reads them from the file itself). It saves them where the owner's Sign-ins are kept (on this Mac, never in the repo) and checks them; fix what it reports and call it again. Without MCP, hand in nothing and tell the owner to enter them on the setup page.

{{#if signUp}}7. Fresh test accounts are on for this project: other runs sign up their own accounts. Also write a cleanup script that deletes them: it reads a comma-separated list of emails from `VB_SIGNUP_EMAILS`, deletes those users (and their data) and nothing else, and refuses to run unless the database is the local one. Set it as `localEnv.cleanup` in vibeboard.config.json. Do not create any fresh account yourself.

{{/if}}Never write a password into a message, a file, a commit or any tool call: the passwords stay in `{{envFile}}`. Do not change the app's sign-in code, do not sign up accounts through the UI, and do not touch other users.

Then end your turn with a short summary: the script you wrote and how to run it, where the accounts were created, whether a sign-in worked, and what the owner should check. Name the roles and emails, never the passwords.
{{#if request}}
The owner adds: {{request}}
{{/if}}{{#if memory}}
Project memory (what the owner and earlier tasks learned about this project):
{{#each memory}}- {{this.text}}
{{/each}}{{/if}}{{#if instructions}}
Project instructions:
{{instructions}}
{{/if}}{{#if typecheck}}
Typecheck: `{{typecheck}}`
{{/if}}
