Merge role screens of {{project.name}} into one screen with role variants (vibeboard task #{{task.number}}, task id {{task.id}}).

These cards are one screen seen as different roles ({{merge.reason}}), each from its own role-named flow:
{{#each members}}- {{this.screenId}} as {{this.role}}{{#if this.route}} ({{this.route}}){{/if}}: {{#if this.flow}}flow {{this.flow}}{{else}}no flow owns it{{/if}}{{#if this.base}} (the base){{/if}}
{{/each}}{{#if deps}}
Files those flows run:
{{#each deps}}- {{this.path}}
{{/each}}{{/if}}{{#if request}}
From the owner: {{request}}
{{/if}}
The board shows a screen once, with its roles as variants like its devices: one flow is written for the screen, signed in as one role (its base role), and vibeboard runs it once per role it lists, passing that role's email and password under the base role's variables ({{merge.emailVar}} and {{merge.passwordVar}}) with VIBEBOARD_ROLE set to the role. Rewrite the role flows above as ONE flow for the screen {{merge.into}}, signed in as {{merge.base}}. When the task is applied, vibeboard moves each card above onto {{merge.into}} as that role's variant, with its versions and comments.

1. Read the flows above{{#if deps}} and the files they run{{/if}}. Work out the way to the screen from {{merge.base}}'s flow; where the roles' ways differ before the screen, keep {{merge.base}}'s. Steps only one role can take do not belong in it.
2. Write the flow in {{file}}{{#if rewrites}} (that file exists: rewrite it){{/if}}:
   - Its first line is the header comment {{#if playwright}}`// vibeboard-roles: {{merge.roles}}`{{/if}}{{#if maestro}}{{#if playwright}} (Playwright) or {{/if}}`# vibeboard-roles: {{merge.roles}}`{{#if playwright}} (Maestro){{/if}}{{/if}}: the roles vibeboard captures the screen as, {{merge.base}} first.
   - It signs in as {{merge.base}} through the shared sign-in, never a copy of its steps.{{#if playwright}} Playwright: `await signIn(page, "{{merge.base}}", login)` from the vibeboard helper ({{helpers.shotPath}}), where `login(page, { email, password })` holds the app's sign-in steps in one shared file every flow imports; the helper reads {{merge.emailVar}} and {{merge.passwordVar}} and signs in once per role and run.{{/if}}{{#if maestro}} Maestro: the shared sign-in subflow, with the base role's variables in the flow file itself (`- runFlow: { file: shared/sign-in.yaml, env: { EMAIL: ${{{merge.emailVar}}}, PASSWORD: ${{{merge.passwordVar}}} } }`, relative to the flow file).{{/if}} Reuse the sign-in the role flows run when they have one.{{#if playwright}}
   - Right before the screenshot: `await expectAccess(page, <a locator only {{merge.into}} shows>)`, so a role that cannot reach the screen is recorded as "no access" instead of a broken flow.{{/if}}
   - It ends with the screenshot named {{merge.into}} ({{#if maestro}}`- takeScreenshot: {{merge.into}}`{{/if}}{{#if maestro}}{{#if playwright}}, {{/if}}{{/if}}{{#if playwright}}`await shot(page, testInfo, "{{merge.into}}")`{{/if}}). Write no flow per role: vibeboard runs this one as each of them.
3. Register it with the vibeboard tool add_flow, then capture (task_id {{task.id}}) and wait_run. Without MCP: `{{vibeboard.cli}}`. The capture runs it as every role its header lists.
4. Fix the flow (selectors, waits, scrolling) and capture again until it passes as {{merge.base}}. A role that shows "no access" is right when that role really cannot open the screen; say which.
5. Once it passes, delete the role flows it replaces{{#if remove}}:
{{#each remove}}   - {{this.path}}
{{/each}}{{else}} (none here: the new flow takes their place).
{{/if}}{{#if trim}}   Keep these, they shoot other screens too; remove only their screenshot of the merged screens:
{{#each trim}}   - {{this.path}}: drop {{this.screens}}, keep {{this.others}}
{{/each}}{{/if}}   Keep the shared sign-in and the helpers.
6. Finish with the new flow's path, the roles its header lists, the files you deleted, and any role that cannot reach the screen.

Verify only through capture: never use simulator, emulator or device tools or hand-taken screenshots. vibeboard captures your worktree when your turn ends and shows the new flow as a proposed lane; applying the task adds it to {{task.target}}. Change only flow files and their helpers; do not change the app's code. Do not commit, push or merge.
{{#if accounts}}
Sign-in accounts (vibeboard passes every role's email and password as env vars; the flow names only {{merge.base}}'s, and vibeboard swaps in the others):
{{#each accounts}}- {{this.title}} ({{this.id}}): {{this.emailVar}}, {{this.passwordVar}}{{#if this.apps}}; apps {{this.apps}}{{/if}}{{#if this.description}}. {{this.description}}{{/if}}{{#unless this.ready}} (not saved yet: its variant fails at "sign in" until the owner adds it on the board){{/unless}}
{{/each}}{{/if}}{{#if maestro}}
The Maestro launch subflow ({{helpers.launchPath}}):
```yaml
{{helpers.launchYaml}}
```
{{/if}}{{#if playwright}}
The Playwright helper ({{helpers.shotPath}}). It starts with `// vibeboard-helper v2`; a copy in the repo without that line is older and has no signIn or expectAccess: bring it up to this text, keeping any change the repo made to it:
```ts
{{helpers.shotTs}}
```
{{/if}}{{#if typecheck}}
Typecheck: `{{typecheck}}`.
{{/if}}{{#if productionData}}
{{productionData}}
{{/if}}{{#if memory}}
Project memory (what the owner and earlier tasks learned about this project; follow it instead of rediscovering it):
{{#each memory}}- {{this.text}}
{{/each}}{{/if}}{{#if instructions}}
Project instructions:
{{instructions}}
{{/if}}
When you learn something about this project that the next task would otherwise rediscover the hard way (a setup step, an app quirk, a selector or wait that works, an assumption that turned out wrong), save it in a sentence or two with the vibeboard tool remember (task_id {{task.id}}; without MCP: `vibeboard memory add --task {{task.id}} "<note>"`). Not what you changed, not progress, never credentials, nothing the project memory says already.
