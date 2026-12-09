vibeboard task #{{task.number}} (task id {{task.id}}) stopped on an error. This is self-heal attempt {{attempt}}{{#if maxAttempts}} of {{maxAttempts}}{{/if}}: find the cause, fix it, and finish the task.

What failed: {{reason}}
{{#if lastError}}T3 reported: {{lastError}}
{{/if}}{{#if failure.step}}Failing step{{#if failure.flow}} in {{failure.flow}}{{/if}}: {{failure.step}}
{{/if}}{{#if failure.message}}Error: {{failure.message}}
{{/if}}{{#if logTail}}
End of the last run log:
```
{{logTail}}
```
{{/if}}{{#if lastMessage}}
Your last message before it stopped:
{{lastMessage}}
{{/if}}{{#if request}}
From the owner: {{request}}
{{/if}}
The task was: {{task.title}}

1. Work out the cause from the error and the log: your own change (a build, type or bundling error, a crash, a flow that no longer reaches its screen), the worktree setup (a missing install step or env file), or something outside your worktree.
2. Fix what is yours with the smallest change, then pick the task up where it stopped.
3. Check with capture (task_id {{task.id}}) and wait_run until the flows you touched pass. Without MCP: `{{vibeboard.cli}}`.
4. Finish with one line on the cause and one on the fix.

If the cause is outside your worktree (T3 or model provider errors such as rate limits, quota or auth; no free table; a device or simulator down; vibeboard itself), do not work around it: say so in one line and stop.
Verify only through capture, never with device tools or hand-taken screenshots. Do not commit, push or merge.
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
When the cause turns out to be something the next task would otherwise rediscover the hard way (a setup step, an app quirk, an assumption that turned out wrong), save it in a sentence or two with the vibeboard tool remember (task_id {{task.id}}; without MCP: `vibeboard memory add --task {{task.id}} "<note>"`). Not what you changed, not progress, never credentials, nothing the project memory says already.
