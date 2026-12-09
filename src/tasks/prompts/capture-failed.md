vibeboard could not capture your work at the end of the turn (task #{{task.number}}, id {{task.id}}{{#if attempt}}, attempt {{attempt}} of {{maxAttempts}}{{/if}}).

Reason: {{reason}}
{{#if failure.step}}Failing step{{#if failure.flow}} in {{failure.flow}}{{/if}}: {{failure.step}}
{{/if}}{{#if flows}}Flows run: {{flows}}
{{/if}}{{#if logTail}}
End of the run log:
```
{{logTail}}
```
{{/if}}
Find the cause first. "page at failure" in the log is what the browser saw: a 404, an error or a sign-in page there means the app turned the browser away or the flow is on the wrong page, so read the app code that serves that page (middleware, route guards, user-agent or auth checks) before you touch selectors or waits. vibeboard starts the dev server, but it serves your worktree's code: what a page shows is the app's doing, not vibeboard's.
Then fix what stops the capture (a build error, a crash, a flow step that no longer matches: keep its screenshot names, a missing worktree setup step) and check again with capture (task_id {{task.id}}) and wait_run; without MCP: `{{vibeboard.cli}}`.
If the cause is outside your worktree (no table free, the device is down, a sign-in the owner has not saved, T3 or vibeboard itself), say so in one line{{#if comment.id}} with reply_to_comment on comment {{comment.id}}{{/if}} and stop.
No device tools or hand-taken screenshots. Do not commit, push or merge.
{{#if instructions}}
Project instructions:
{{instructions}}
{{/if}}{{#if memory}}
Project memory (what the owner and earlier tasks learned about this project; follow it instead of rediscovering it):
{{#each memory}}- {{this.text}}
{{/each}}{{/if}}
Learned something the next task would otherwise rediscover the hard way? Save it in a sentence with remember (task_id {{task.id}}; without MCP: `vibeboard memory add --task {{task.id}} "<note>"`). Not progress, never credentials, nothing the memory says already.
