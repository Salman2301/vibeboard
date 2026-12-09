{{task.target}} has moved since this task started (vibeboard task #{{task.number}}, task id {{task.id}}){{#if behindBy}}: it is {{behindBy}} commit{{#unless single}}s{{/unless}} ahead of your fork{{/if}}.
{{#if conflicts}}Try {{try.n}} cannot be applied: it conflicts with {{task.target}} in:
{{#each conflicts}}- {{this.path}}
{{/each}}{{else}}Bring your work up to date with it so the screenshots match what will land.
{{/if}}
1. Merge {{task.target}} ({{targetSha}}) into your branch {{task.branch}}: `git merge {{targetSha}}`. Do not rebase, and do not merge or push to any other branch.
2. Resolve every conflict so both the change on {{task.target}} and your change survive. Keep your change's intent; drop nothing from {{task.target}}.
3. {{#if typecheck}}Typecheck with `{{typecheck}}`, then c{{else}}C{{/if}}apture the affected screens (capture with task_id {{task.id}}, then wait_run; without MCP: `{{vibeboard.cli}}`) to check the result.
4. Finish with what conflicted and how you resolved it.

A merge commit on your own branch is fine here. Do not push. vibeboard captures a new try when your turn ends, and that try applies cleanly.
