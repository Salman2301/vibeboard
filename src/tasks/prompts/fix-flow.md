A vibeboard flow of {{project.name}} is failing (vibeboard task #{{task.number}}, task id {{task.id}}).

Flow: {{flow.name}} — {{flow.path}} (app {{app.title}}, {{app.runner}})
{{#if failure.step}}Failing step{{#if failure.stepIndex}} {{failure.stepIndex}}{{#if failure.stepCount}} of {{failure.stepCount}}{{/if}}{{/if}}: {{failure.step}}
{{/if}}{{#if failure.message}}Error: {{failure.message}}
{{/if}}{{#if failure.since}}Failing since {{failure.since}}.
{{/if}}{{#if failure.image}}The screen at the failure is attached as an image; also at {{failure.image}}
{{/if}}{{#if request}}
From the owner: {{request}}
{{/if}}{{#if logTail}}
End of the run log:
```
{{logTail}}
```
{{/if}}
1. Find out why it fails: read the flow and the screen at the failure. Decide whether the flow is wrong (a renamed text, a moved button, a missing wait or scroll) or the app is broken.
2. Fix the flow when the flow is wrong. Fix the app only when the app is broken, with the smallest change. Say which one it was and why.
3. Capture the flow (capture with task_id {{task.id}} and flows ["{{flow.path}}"], then wait_run; without MCP: `{{vibeboard.cli}} --flow {{flow.path}}`) until it passes.
4. Finish with the cause, the fix and the passing run.

Keep the flow's screenshot names: they are the screen ids on the board. Verify only through capture: never use simulator, emulator or device tools or hand-taken screenshots. vibeboard captures your worktree when your turn ends. Do not commit, push or merge.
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
