Split a journey flow of {{project.name}} into one flow per screen (vibeboard task #{{task.number}}, task id {{task.id}}).

Flow: {{flow.name}} — {{flow.path}} (app {{app.title}}, {{app.runner}}){{#if flow.roles}}, signed in as {{flow.roles}}{{/if}}
It takes {{screenCount}} screens, in order:
{{#each screens}}{{@number}}. {{this.id}}{{#if this.targetedBy}}: {{this.targetedBy}} targets it already, write no flow for it{{else}} → {{this.file}}{{#if this.current}} (this file: rewrite it to end at this screen){{/if}}{{/if}}
{{/each}}{{#if steps}}
Its steps, as the board reads them:
{{#each steps}}{{@number}}. {{#if this.freshTest}}(next test, on a fresh page) {{/if}}{{this.label}}{{#if this.file}} (in {{this.file}}){{/if}}
{{/each}}{{/if}}{{#if deps}}
Files it runs:
{{#each deps}}- {{this.path}}
{{/each}}{{/if}}{{#if request}}
From the owner: {{request}}
{{/if}}
The board wants one flow per target screen: a flow reaches one screen, and its last screenshot is that screen (its target). Each screen then has its own way in, goes stale only when its own flow or what that flow runs changes, and opens to the end of its own flow. This journey takes several screens in one file; rewrite it as one flow per screen it takes.

1. Read the flow{{#if deps}} and the files it runs{{/if}}. For each screen above, work out the steps that reach it from the launch: everything before its screenshot that the screen needs (signed in, the state it shows). A shortcut is fine when the screen looks the same (open its route instead of clicking through to it); the steps that create the state it shows are not optional.
2. Share the start instead of copying it: the sign-in and any setup every flow needs go in one place the new flows run.{{#if maestro}} Maestro: one subflow in a subfolder, so its name never clashes with a screen's flow (`- runFlow: { file: shared/sign-in.yaml, env: { EMAIL: ..., PASSWORD: ... } }`, relative to the flow file), after the launch subflow.{{/if}}{{#if playwright}} Playwright: the app's sign-in steps in one function in its own file next to {{helpers.shotPath}} (`export async function login(page, { email, password })`), which each spec imports and hands to the vibeboard helper: `await signIn(page, "<role>", login)`.{{/if}} Reuse the one the journey runs when it has one. The shared part takes no screenshot.
3. Write one flow per screen, in the file listed next to it (named after the screen id; when that file exists already for something else, keep the screen id at the start of a new name): it runs the shared start, reproduces the steps to its screen, and ends with that screen's screenshot under the SAME screen id ({{#if maestro}}`- takeScreenshot: <screen-id>`{{/if}}{{#if maestro}}{{#if playwright}}, {{/if}}{{/if}}{{#if playwright}}`await shot(page, testInfo, "<screen-id>")`, with `await expectAccess(page, <locator>)` right before it{{/if}}). Keeping the ids keeps each screen's versions and comments on the board: the screen moves to its new flow, which owns it from then on. Write no flow for a screen another flow targets already; reach it on the way without a screenshot. Take a screenshot of a screen on the way only when no flow targets that screen.
4. Register each new flow with the vibeboard tool add_flow, then capture (task_id {{task.id}}) and wait_run. Without MCP: `{{vibeboard.cli}}`.
5. Fix the flows (selectors, waits, scrolling) and capture again until every one passes. {{#if keepsPath}}{{flow.path}} stays as its screen's own flow.{{else}}Then delete {{flow.path}}: its screens all have their own flows now.{{/if}} Keep the files it ran when a new flow runs them.
6. Finish with the list of new flows and the screen each one targets, where the shared sign-in and setup live, and any screen you could not reach on its own.

Verify only through capture: never use simulator, emulator or device tools or hand-taken screenshots. vibeboard captures your worktree when your turn ends and shows the new flows as proposed lanes; applying the task adds them to {{task.target}}. Change only flow files and their helpers; do not change the app's code. Do not commit, push or merge.
{{#if accounts}}
Sign-in accounts: sign in as one of these roles instead of signing up a new account. vibeboard passes every flow each role's email and password as env vars.{{#if playwright}} Playwright: `await signIn(page, "member", login)` from the vibeboard helper signs in as that role: it reads MEMBER_EMAIL and MEMBER_PASSWORD, signs in once per role and run and starts later flows from that session; `login(page, { email, password })` holds the app's sign-in steps, written once in a shared file every spec imports.{{/if}}{{#if maestro}} Maestro: use the variables in the flow file itself (not only in the shared sign-in it runs), so vibeboard knows which role the flow needs: `- runFlow: { file: shared/sign-in.yaml, env: { EMAIL: ${MEMBER_EMAIL}, PASSWORD: ${MEMBER_PASSWORD} } }`.{{/if}}{{#if flow.roles}} Each new flow signs in as the journey does ({{flow.roles}}).{{/if}}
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
{{/if}}{{#if productionData}}
{{productionData}}
{{/if}}{{#if signUp}}
{{signUp}}
{{/if}}{{#if memory}}
Project memory (what the owner and earlier tasks learned about this project; follow it instead of rediscovering it):
{{#each memory}}- {{this.text}}
{{/each}}{{/if}}{{#if instructions}}
Project instructions:
{{instructions}}
{{/if}}
When you learn something about this project that the next task would otherwise rediscover the hard way (a setup step, an app quirk, a selector or wait that works, an assumption that turned out wrong), save it in a sentence or two with the vibeboard tool remember (task_id {{task.id}}; without MCP: `vibeboard memory add --task {{task.id}} "<note>"`). Not what you changed, not progress, never credentials, nothing the project memory says already.
