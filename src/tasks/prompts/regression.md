Unexpected change on the vibeboard board of {{project.name}} (vibeboard task #{{task.number}}, task id {{task.id}}).

Screen: {{screen.title}} ({{screen.id}}){{#if screen.device}} on {{screen.device}}{{#if screen.viewport}} ({{screen.viewport}}){{/if}}{{/if}}{{#if screen.role}} as {{screen.role}} (a role variant: the screen's flow run signed in as {{screen.role}}){{/if}} · app {{app.title}}{{#if flow.path}} · flow {{flow.path}}{{/if}}
{{#if screen.route}}Route: {{screen.route}}
{{/if}}The screen changed{{#if change.percent}} ({{change.percent}}% of its pixels){{/if}} on a commit recapture, and no comment or task asked for it.
Before{{#if before.version}} (v{{before.version}}){{/if}}: {{before.path}}
After{{#if after.version}} (v{{after.version}}){{/if}}: {{after.path}}
Both are attached as images, before first.{{#if after.commit}} The change appeared at commit {{after.commit}}.{{/if}}
{{#if request}}
From the owner: {{request}}
{{/if}}
1. Find the code change that altered this screen (git log and diff of the app's inputs around {{#if after.commit}}{{after.commit}}{{else}}the latest commits{{/if}}).
2. Restore the intended look (the before image) without undoing the rest of that change. If the new look is clearly deliberate elsewhere in the code, stop and explain instead of reverting it.
3. Capture the screen (capture with task_id {{task.id}} and screens ["{{screen.id}}"]{{#if screen.device}}, devices ["{{screen.device}}"]{{/if}}, then wait_run; without MCP: `{{vibeboard.cli}} --screen {{screen.id}}{{#if screen.device}} --device {{screen.device}}{{/if}}`) and compare it to the before image.
4. Finish with the cause and the fix, mentioning @{{screen.id}}{{#if screen.device}}@{{screen.device}}{{/if}}{{#if screen.role}} as {{screen.role}}{{/if}}.

Verify only through capture: never use simulator, emulator or device tools or hand-taken screenshots. vibeboard captures your worktree when your turn ends. Do not commit, push or merge.
{{#if typecheck}}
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
