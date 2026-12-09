{{#if newComment}}New comment #{{comment.number}} (comment id {{comment.id}}) from {{reply.author}}{{#if screen.id}}, pinned on @{{screen.id}}{{#if screen.device}} on {{screen.device}}{{/if}}{{#if screen.role}} as {{screen.role}}{{/if}} as this task's try shows it{{/if}}; it continues task #{{task.number}} in this thread:{{else}}New reply on vibeboard comment #{{comment.number}} (comment id {{comment.id}}{{#if screen.id}}, screen @{{screen.id}}{{#if screen.device}} on {{screen.device}}{{/if}}{{#if screen.role}} as {{screen.role}}{{/if}}{{/if}}) from {{reply.author}}, for task #{{task.number}}:{{/if}}

{{reply.text}}

For the whole thread and the screenshot, call the vibeboard tool get_comment with id {{comment.id}}.

If it asks for a change or a question, act on it as before: Starting:/Ending: replies with reply_to_comment on comment {{comment.id}}, check through vibeboard capture only (never device tools or hand-taken screenshots), and do not commit, push, merge or resolve the comment. vibeboard captures a new try when your turn ends.
A request to run a flow or get a screenshot is a capture, not a code change. Asked to continue a flow or show what comes next ("continue with X", "tap X", "open the next screen")? Extend the flow that reaches {{#if screen.id}}@{{screen.id}}{{else}}the screen{{/if}} past it: do that step, take a screenshot named after each new screen, capture, and name the new screens as @screen-id. Stop before a step that would write data the project instructions forbid, and say where and why. If a capture fails, read "page at failure" in its result first: a 404, an error or a sign-in page there means the app turned the browser away or the flow is on the wrong page. vibeboard starts the dev server, but it serves your worktree's code: what a page shows is the app's doing, so find the code that answers it.
If it needs nothing from you (a thanks, an OK, a note to someone else), do nothing and do not reply.
{{#if instructions}}
Project instructions:
{{instructions}}
{{/if}}{{#if memory}}
Project memory (follow it instead of rediscovering it):
{{#each memory}}- {{this.text}}
{{/each}}{{/if}}