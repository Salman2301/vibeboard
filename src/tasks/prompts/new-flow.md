New flow for the vibeboard board of {{project.name}} (vibeboard task #{{task.number}}, task id {{task.id}}):

{{request}}

Write the flow first; the screen follows from running it. The board wants one flow per target screen: a flow reaches one screen, and its last screenshot is that screen (its target). The request names a screen or a journey to one: write the flow for the screen it ends on, or one flow per screen when it asks for several.
{{#if app.id}}App: {{app.title}} ({{app.id}}), {{app.platform}}, {{app.runner}} flows in {{app.flowsDir}}/.
{{else}}Apps:
{{#each apps}}- {{this.title}} ({{this.id}}): {{this.platform}}, {{this.runner}} flows in {{this.flowsDir}}/
{{/each}}{{/if}}{{#if flows}}
Flows that exist already (write no flow for a screen one of them targets; copy the setup and sign-in from them):
{{#each flows}}- {{this.path}} ({{this.app}}): {{this.name}}{{#if this.target}} — targets {{this.target}}{{/if}}
{{/each}}{{/if}}
1. Write the flow in the app's flows directory, named after its screen id{{#if maestro}} (Maestro: `<screen-id>.yaml`){{/if}}{{#if playwright}} (Playwright: `<screen-id>.spec.ts`){{/if}}: a stable kebab-case id that says what the screen shows.{{#if maestro}} Maestro flows start with the launch subflow `- runFlow: vibeboard/launch.yaml` (relative to the flow file).{{/if}} The flow reaches its screen and ends with that screen's screenshot ({{#if maestro}}`- takeScreenshot: <screen-id>`{{/if}}{{#if maestro}}{{#if playwright}}, {{/if}}{{/if}}{{#if playwright}}`await shot(page, testInfo, "<screen-id>")`, with `await expectAccess(page, <locator>)` right before it{{/if}}). When the board has the screen already but no flow targets it (another flow only shoots it on the way), reuse its id: the screen moves to your flow with its history. Take a screenshot of a screen on the way only when the board does not have it yet and no flow targets it.
2. Run the sign-in, and any setup the other flows share, through the subflow or helper they use instead of copying its steps; when there is none, write it once{{#if maestro}} (Maestro: a subflow in a subfolder, `shared/sign-in.yaml`){{/if}}{{#if playwright}} (Playwright: the app's sign-in steps in one `login(page, { email, password })` function in its own file next to {{helpers.shotPath}}, handed to the helper's `await signIn(page, "<role>", login)`){{/if}}. Sign in as the screen's base role and list the other roles in the flow's header (see the sign-in accounts below).
3. Register it with the vibeboard tool add_flow, then capture (task_id {{task.id}}) and wait_run. Without MCP: `{{vibeboard.cli}}`.
4. Fix the flow until it passes. If the way to the screen needs app changes to work (a missing testID, a real bug), make the smallest change and say what and why.
5. Finish with each flow's path, the screen it targets, the roles its header lists, any screen it shoots on the way, and anything left out.

Verify only through capture: never use simulator, emulator or device tools or hand-taken screenshots. vibeboard captures your worktree when your turn ends and shows the flow as a proposed lane; applying the task adds it to {{task.target}}. Do not commit, push or merge.
{{#if accounts}}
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
