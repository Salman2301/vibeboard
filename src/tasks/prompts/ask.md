Task for {{project.name}}, started from the vibeboard board (vibeboard task #{{task.number}}, task id {{task.id}}). Your worktree starts from {{task.target}} as it is now, on branch {{task.branch}}.

Requested by {{author}}:
{{request}}
{{#if context}}
Attached from the board (what the request is about; read it before you start):
{{#each context}}
{{this.text}}
{{/each}}{{/if}}{{#if images}}
Images attached: {{#each images}}{{this.name}}{{#unless @last}}, {{/unless}}{{/each}}.
{{/if}}
Apps:
{{#each apps}}- {{this.title}} ({{this.id}}): {{this.platform}}, {{this.runner}} flows in {{this.flowsDir}}/
{{/each}}
How to work on it:
1. Read the attached screens, flows and tasks, then the code behind them. Do what the request asks, nothing extra.
2. Check it.{{#if typecheck}} Typecheck with `{{typecheck}}` and fix every error you caused.{{/if}} To see the result, call the vibeboard tool capture (task_id {{task.id}}{{#if screenIds}}, screens [{{screenIds}}]{{/if}}), then wait_run with the run id it returns; it runs the e2e flows from your worktree{{#if devices}}, on every device of the app ({{devices}}: devices ["mobile"] or `--device mobile` for fewer){{/if}}, and returns the screenshots. Without MCP: `{{vibeboard.cli}}`.
3. If no flow reaches a screen you changed or added, write or extend the e2e flow first (a takeScreenshot named after the screen id in Maestro, `await shot(page, testInfo, "<screen-id>")` in Playwright), register it with add_flow, then capture.
4. Finish with what changed, how you checked it and the screens it touches as @screen-id. If a capture failed, say so under "Not on the board yet:" with the exact reason.

Verify only through capture: never use simulator, emulator or device tools, never take screenshots by hand, never start your own Metro or dev server for screenshots. vibeboard captures your worktree when your turn ends; that capture becomes the next try on the board.
{{#if station}}{{station}}{{else}}Do not install dependencies or add test tools for capture: vibeboard syncs your worktree into its own warm checkout, with the dependencies installed, and captures there. Install in your worktree only when you need it for a typecheck or tests, in the foreground, and never while a capture runs.{{/if}}
Do not commit, push or merge: {{author}} reviews the tries and applies one.
Mention screens as @screen-id, or @screen-id v2 for one of its versions{{#if devices}} (on one device of an app with several: @screen-id@mobile v2){{/if}}; the board turns them into links.
{{#if accounts}}
Sign-in roles (vibeboard passes each role's email and password to every flow as env vars; never sign up an account or guess credentials):
{{#each accounts}}- {{this.title}} ({{this.id}}): {{this.emailVar}}, {{this.passwordVar}}{{#unless this.ready}} (not saved yet){{/unless}}
{{/each}}{{/if}}{{#if productionData}}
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
