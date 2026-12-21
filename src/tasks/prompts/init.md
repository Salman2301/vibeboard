Set up {{project.name}} on vibeboard (vibeboard task #{{task.number}}, task id {{task.id}}).

vibeboard keeps a board of every screen of the app, captured by end-to-end flows, and explores the app with agents under a budget of new screens. Before the first explore, the owner needs to know the app's roles, environments and routes. Find them by reading this repository, and submit them for the owner to review.

This task is read-only. You work in the owner's own checkout ({{project.root}}): do not edit, create or delete files, do not install anything, do not run the app, its tests, seeds, scripts or migrations, and do not commit, push or switch branches. Reading files and read-only git commands (`git branch -a`, `git log`, `git show`) are fine.
{{#if current.roles}}
The setup ran before. Roles: {{current.roles}}. Environments: {{current.environments}}. Explore budget: {{current.budget}} new screens. Propose what is right now; the owner merges it with what is there.
{{/if}}
Apps vibeboard knows:
{{#each apps}}- {{this.title}} ({{this.id}}): {{this.platform}}, {{this.runner}} flows in {{this.flowsDir}}/
{{/each}}{{#if accounts}}
Sign-in roles vibeboard knows already (keep their ids):
{{#each accounts}}- {{this.title}} ({{this.id}}){{#if this.description}}: {{this.description}}{{/if}}
{{/each}}{{/if}}
Find out:
1. Roles. Read the auth and role model: user role enums, RBAC tables, middleware, route guards, layouts that redirect. Propose "public" (signed out) plus one role per kind of signed-in user that sees different screens ("member", "admin"). Ids are lower-case letters, digits and "-". For each: what it can do, the apps it uses, where it lands after sign-in.
2. How sign-in works, per role: email and password, magic link, OAuth, SSO, a dev bypass. Say what an automated flow can do and what it cannot ("magic link: not automatable without a mail catcher").
3. Test accounts. Where they come from: seed scripts, fixtures, `.env.example`, docs. Point at the file and the account ("prisma/seed.ts creates admin1-acme@example.com"). Never copy a password, token or secret, not even from an example file: the owner enters passwords on the setup page.
4. Routes per role. Read the routes (Next app or pages dir, react-router, Expo Router, navigators) and list the pages each role can reach, with a title and a priority from 0 to 100: main journeys high, rare settings and edge states low. Paths only, ids as `:id` ("/projects/:id/settings").
5. Environments. Run `git branch -a` and see which of main, staging, production, develop (or the like) exist. Read the deploy config (Vercel, Netlify, Wrangler, Fly, CI workflows) for which branch deploys where, and the deployed URLs. The base branch is {{baseBranch}}; list it first. Mark an environment production only when the deploy config, the CI or the docs show that its branch deploys to the live site. A template, a fresh clone or a repo with no deploy config has no production environment: leave every one false. A demo URL in the README is not the owner's deployment.
6. Production data. Find out whether running the app on this machine reads and writes production data: a real `.env` (not an example) points at a hosted production database or API, or the docs say the app only runs against production. When it does, say true: then every agent only signs in and looks. A fresh clone with only an `.env.example` and no `.env` reaches nothing yet: say false, even when it has no local database or seed (vibeboard can set one up).
7. Notes. Things every agent working on this project should know and would otherwise rediscover: how to reach a screen, a required env var name, a flaky area. One or two sentences each, never credentials.

Submit with the vibeboard tool submit_setup (task_id {{task.id}}): summary, roles, environments, routes, notes, productionData. It checks what you send and tells you what to fix; fix it and submit again. Without MCP, write the same JSON object to a file outside the repository and run `{{submitCli}}`.

Then end your turn with a short summary: what you found, what you could not find out, and what the owner should check.
{{#if productionData}}
{{productionData}}
{{/if}}{{#if memory}}
Project memory (what the owner and earlier tasks learned about this project):
{{#each memory}}- {{this.text}}
{{/each}}{{/if}}{{#if instructions}}
Project instructions:
{{instructions}}
{{/if}}
