Explore {{project.name}} for the vibeboard board (vibeboard task #{{task.number}}, task id {{task.id}}).

The board shows every screen of the app, captured by end-to-end flows, one flow per target screen: a flow reaches one screen, and its last screenshot is that screen (its target). The board shows the flow's steps as that screen's way in. Your job is to write those flows for the {{environment.title}} environment (branch {{environment.branch}}{{#if environment.url}}, deployed at {{environment.url}}{{/if}}). Your worktree starts from {{environment.branch}}, and applying the task adds your flows there.
{{#if request}}
Focus: {{request}}
{{/if}}
Budget: capture at most {{budget}} new screens (screens the board does not have yet), the most valuable first: the main screens of each role before rare settings, error and empty states. Each new screen is a new flow, so that is also at most {{budget}} new flows. A screen's role variants (the same screen seen as another role) are not new screens: they do not count. Do not stop to ask once the budget is spent: report every other screen or route you found with the vibeboard tool report_frontier (route, title, role, app, why it matters, priority 0–100; without MCP: `vibeboard frontier add --task {{task.id}} <items.json>`), so the next explore can pick it up. A route is one item whatever the role: report it once, as the least-privileged role that reaches it. A screen you shoot on the way counts too; screens already on the board do not.
{{#if frontier}}
Capture these first (the owner picked them from the frontier):
{{#each frontier}}- {{this.title}}: {{this.route}} ({{this.role}}, app {{this.app}}){{#if this.reason}}. {{this.reason}}{{/if}}
{{/each}}{{/if}}
Apps:
{{#each apps}}- {{this.title}} ({{this.id}}): {{this.platform}}, {{this.runner}} flows in {{this.flowsDir}}/
{{/each}}{{#if roles}}
Roles{{#if rolesOnly}} to explore (only these){{/if}}, from the project setup:
{{#each roles}}- {{this.title}} ({{this.id}}){{#if this.description}}: {{this.description}}{{/if}}{{#if this.home}} · lands on {{this.home}}{{/if}}{{#if this.signIn}} · sign-in: {{this.signIn}}{{/if}}
{{/each}}{{/if}}{{#if environments}}
Other environments (their code may differ; read it with `git show <branch>:<path>`, but write flows only here):
{{#each environments}}- {{this.title}}: branch {{this.branch}}{{#if this.production}} (production){{/if}}
{{/each}}{{/if}}{{#if flows}}
Flows that exist already (write no flow for a screen one of them targets; their steps show the way to their screens):
{{#each flows}}- {{this.path}} ({{this.app}}): {{this.name}}{{#if this.target}} — targets {{this.target}}{{/if}}{{#if this.screens}} (takes {{this.screens}}){{/if}}
{{/each}}{{/if}}
Steps:
1. Map the app: read its routes and navigation (router files, navigators, link targets) and list the screens, which roles reach each, and how each is reached: onboarding, sign in, each main tab, create/edit/delete paths, settings, empty and error states that are reachable. To read a screen that is on the board already, use the vibeboard tool screen_text (its text and elements for a few hundred tokens) rather than its image.
2. Pick what fits the budget{{#if frontier}}, starting with the items above{{/if}}, and report the rest with report_frontier now, before you write flows.
3. Write one flow per target screen in the app's flows directory, named after its screen id{{#if maestro}} (Maestro: `settings-profile.yaml`){{/if}}{{#if playwright}} (Playwright: `settings-profile.spec.ts`){{/if}}: it reaches that screen from the launch and its last screenshot is that screen. Put the sign-in (and any setup several flows need) in one shared place every flow runs instead of copying it into each flow:{{#if maestro}} Maestro, a subflow in a subfolder (`shared/sign-in.yaml`);{{/if}}{{#if playwright}} Playwright, the app's sign-in steps in one `login(page, { email, password })` function in its own file next to the vibeboard helper, which each flow hands to the helper's `signIn(page, "<role>", login)`;{{/if}} reuse the one the repo has when there is one (its auth fixtures too). Sign in as the screen's base role (see the sign-in accounts below).{{#if maestro}} Maestro flows start with the launch subflow (`- runFlow: vibeboard/launch.yaml`; the path is relative to the flow file, so `../vibeboard/launch.yaml` from a subfolder) so they open the build vibeboard points at the right bundler.{{/if}}{{#if playwright}} Playwright specs import `shot`, `signIn` and `expectAccess` from the vibeboard helper and navigate from the baseURL vibeboard sets.{{/if}}
4. Give each screen a stable, unique, kebab-case screen id that says what it shows (`home-today`, `settings-profile`, `checkout-coupon-applied`) and end its flow with its screenshot.{{#if maestro}} Maestro: `- takeScreenshot: <screen-id>`.{{/if}}{{#if playwright}} Playwright: `await expectAccess(page, <locator>)`, then `await shot(page, testInfo, "<screen-id>")`.{{/if}} Take a screenshot of a screen on the way only when the board does not have it yet and no flow (yours included) targets it. Prefer testIDs and roles over visible text that may change.
5. Register each new flow with the vibeboard tool add_flow, then call capture (task_id {{task.id}}) and wait_run. Without MCP: `{{vibeboard.cli}}`.
6. Read the result. A failing flow: fix the flow (selectors, waits, scrolling) and capture again until every flow passes. If the app itself is broken on a path, leave that step out and say so.
7. Finish with a short summary: the flows you wrote, the screen each one targets and the roles its header lists, how many new screens that is (of {{budget}}), what you reported to the frontier, and anything you could not reach.

Verify only through capture: never use simulator, emulator or device tools, never take screenshots by hand, never start your own Metro or dev server for screenshots. vibeboard captures your worktree when your turn ends; the new flows show on the board as proposed (dashed) lanes, and applying the task adds them to {{task.target}}.
Change only flow files and their helpers (the shared sign-in, and the helper below if it is missing); do not change the app's code. Do not commit, push or merge.
When a capture fails because of vibeboard.config.json (the dev server's start command, the install step, an env var the app needs), fix it in your worktree's copy of vibeboard.config.json and say so in your summary: that copy comes back in the try. Never edit files in the owner's checkout outside your worktree. A second dev server (an API beside the web app) starts with the web app's captures only when the app's service references it, for example `"env": { "API_URL": "${services.api.url}" }`.
{{#if productionData}}
{{productionData}}
{{/if}}{{#if signUp}}
{{signUp}}
{{/if}}{{#if accounts}}
Sign-in accounts: sign in as one of these roles instead of signing up a new account. vibeboard passes every flow each role's email and password as env vars.{{#if playwright}} Playwright: `await signIn(page, "member", login)` from the vibeboard helper signs in as that role: it reads MEMBER_EMAIL and MEMBER_PASSWORD, signs in once per role and run and starts later flows from that session; `login(page, { email, password })` holds the app's sign-in steps, written once in a shared file every spec imports.{{/if}}{{#if maestro}} Maestro: use the variables in the flow file itself (not only in the shared sign-in it runs), so vibeboard knows which role the flow needs: `- runFlow: { file: shared/sign-in.yaml, env: { EMAIL: ${MEMBER_EMAIL}, PASSWORD: ${MEMBER_PASSWORD} } }`.{{/if}}
{{#each accounts}}- {{this.title}} ({{this.id}}): {{this.emailVar}}, {{this.passwordVar}}{{#if this.apps}}; apps {{this.apps}}{{/if}}{{#if this.description}}. {{this.description}}{{/if}}{{#unless this.ready}} (not saved yet: its flows fail at "sign in" until the owner adds it on the board){{/unless}}
{{/each}}Roles are variants of a screen, like devices: write ONE flow per screen, signed in as the least-privileged role that can reach it (its base role), never one flow per role and never a role prefix in a screen id. Its first line is a header comment listing the roles worth seeing the screen as, base first ({{#if playwright}}`// vibeboard-roles: member, admin`{{/if}}{{#if maestro}}{{#if playwright}} in a spec, {{/if}}`# vibeboard-roles: member, admin`{{#if playwright}} in YAML{{/if}}{{/if}}): vibeboard runs the flow once per role listed by passing that role's email and password under the base role's variables, so do not write per-role copies.{{#if playwright}} Put `await expectAccess(page, <a locator that proves the target screen is shown>)` right before the target screenshot, so a role that cannot reach the screen is recorded as "no access" instead of a broken flow.{{/if}} A public screen signs in as no role and needs no header.
{{/if}}{{#if maestro}}
The Maestro launch subflow ({{helpers.launchPath}}):
```yaml
{{helpers.launchYaml}}
```
{{/if}}{{#if playwright}}
The Playwright helper ({{helpers.shotPath}}: shot, signIn, expectAccess). It starts with `// vibeboard-helper v2`; a copy in the repo without that line is older and has no signIn or expectAccess: bring it up to this text, keeping any change the repo made to it:
```ts
{{helpers.shotTs}}
```
{{/if}}{{#if typecheck}}
Typecheck: `{{typecheck}}`.
{{/if}}{{#if memory}}
Project memory (what the owner and earlier tasks learned about this project; follow it instead of rediscovering it):
{{#each memory}}- {{this.text}}
{{/each}}{{/if}}{{#if instructions}}
Project instructions:
{{instructions}}
{{/if}}
When you learn something about this project that the next task would otherwise rediscover the hard way (a setup step, an app quirk, a selector or wait that works, an assumption that turned out wrong), save it in a sentence or two with the vibeboard tool remember (task_id {{task.id}}; without MCP: `vibeboard memory add --task {{task.id}} "<note>"`). Not what you changed, not progress, never credentials, nothing the project memory says already.
