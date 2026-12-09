{{comment.author}} asks, on the vibeboard board of {{project.name}} (comment #{{comment.number}}, id {{comment.id}}; task #{{task.number}}, id {{task.id}}):

{{comment.text}}
{{#if replies}}
Thread so far:
{{#each replies}}- {{this.author}}: {{this.text}}
{{/each}}{{/if}}{{#if otherComments}}
This task also answers:
{{#each otherComments}}- comment #{{this.number}} (id {{this.id}}){{#if this.screen}} on @{{this.screen}}{{#if this.device}} ({{this.device}}){{/if}}{{#if this.role}} as {{this.role}}{{/if}}{{/if}}: {{this.text}}{{#if this.element}}
  Element: {{this.element}}{{/if}}{{#if this.component}}
  Component: {{this.component}}{{/if}}
{{/each}}{{/if}}
{{#if screen.id}}Screen: {{screen.title}} ({{screen.id}}){{#if screen.device}} on {{screen.device}}{{#if screen.viewport}} ({{screen.viewport}}){{/if}}{{/if}}{{#if screen.role}} as {{screen.role}}{{/if}}{{#if screen.version}}, v{{screen.version}}{{/if}} · app {{app.title}} ({{app.platform}}){{#if flow.name}} · flow "{{flow.name}}"{{/if}}
{{#if screen.route}}Route: {{screen.route}}
{{/if}}{{#if flow.path}}Flow file: {{flow.path}} (the e2e flow that reaches this screen)
{{/if}}{{#if screenshot.path}}Screenshot: attached as an image{{#if screenshot.annotated}}, with the pin and the marks drawn on it{{/if}}; also at {{screenshot.path}}
{{/if}}Pin: {{pin.where}}
{{#if pin.element}}Element: {{pin.element}}
{{/if}}{{#if component.name}}Component: {{component.description}}{{#if component.only}} (about the component as a whole: change it where it is written, and check every place it renders){{/if}}
{{/if}}{{else}}This is a note on the board, not pinned to a screen.
{{/if}}{{#if annotations}}Marks on the screenshot:
{{#each annotations}}- {{this.description}}
{{/each}}{{/if}}{{#if attachments}}Reference images attached: {{#each attachments}}{{this.name}}{{#unless @last}}, {{/unless}}{{/each}}.
{{/if}}{{#if environment.branch}}Captured on the {{environment.title}} environment page (branch {{environment.branch}}). Your worktree starts from {{task.target}} instead (the board's capture of this screen there), on branch {{task.branch}}: read {{environment.branch}}'s code with `git show {{environment.branch}}:<path>` where it differs.
{{else}}{{#if shot.branch}}Captured from branch {{shot.branch}}{{#if shot.dirty}} with uncommitted changes{{/if}}. Your worktree starts from exactly that state, on branch {{task.branch}}.
{{/if}}{{/if}}{{#if productionData}}
{{productionData}}
{{/if}}{{#if signUp}}
{{signUp}}
{{/if}}{{#if instructions}}
Project instructions:
{{instructions}}
{{/if}}{{#if memory}}
Project memory (what the owner and earlier tasks learned about this project; follow it instead of rediscovering it):
{{#each memory}}- {{this.text}}
{{/each}}{{/if}}
How to do it:
1. Reply "Starting: " and one line on your plan (reply_to_comment, comment {{comment.id}}).
2. Asked to run a flow, take a screenshot or show a screen? That is a capture, not a code change: skip to 3. Asked to continue the flow or show what comes next ("continue with X", "tap X", "open the next screen")? Extend the flow that reaches the screen past it: do that step, take a screenshot named after each new screen, then capture and name the new screens as @screen-id; stop before a step that would write data the project instructions forbid, and say where and why. Otherwise change only what the comment asks.{{#if typecheck}} Typecheck with `{{typecheck}}`.{{/if}}
3. Capture: the vibeboard tool capture (task_id {{task.id}}{{#if screen.id}}, screens ["{{screen.id}}"]{{/if}}{{#if screen.device}}, devices ["{{screen.device}}"]{{/if}}), then wait_run with its run id. Without MCP: `{{vibeboard.cli}}{{#if screen.id}} --screen {{screen.id}}{{/if}}{{#if screen.device}} --device {{screen.device}}{{/if}}`.{{#if screen.device}}
   The comment is on the {{screen.device}} layout: change that one, and keep the app's other devices as they are (the capture at the end of your turn takes every device).{{/if}}{{#if screen.role}}
   The comment is on the screen as {{screen.role}} sees it (vibeboard runs the screen's flow signed in as {{screen.role}} too, whenever it captures the screen): change what {{screen.role}} sees, and keep the other roles' view as it is unless the comment asks otherwise.{{/if}}
   No flow reaches the screen? Write one first, register it with add_flow, then capture. Maestro: `- takeScreenshot: <screen-id>`. Playwright: a screen is an attachment named "vibeboard:<screen-id>" (`await testInfo.attach("vibeboard:<screen-id>", { body: await page.screenshot(), contentType: "image/png" })`, or `shot(page, testInfo, "<screen-id>")` from the app's vibeboard.ts when it has one); other names never reach the board.
   A capture failed? Read "page at failure" in the result before anything else. A 404, an error or a sign-in page there means the app turned the browser away or the flow is on the wrong page. vibeboard starts the dev server, but it serves your worktree's code: find the code that answers the page.
4. Reply "Ending: " with what changed, how you checked it (the capture run id, the typecheck) and the screens as @screen-id. If nothing reached the board, add "Not on the board yet:" and the exact reason. Ask {{comment.author}} to review the try.

Rules:
- vibeboard owns the devices and dev servers: no simulator, emulator or device tools, no hand-taken screenshots, no Metro or dev server of your own.
{{#if station}}- {{station}}
{{/if}}- Do not commit, push, merge, rebase or resolve the comment. When your turn ends vibeboard captures your worktree as the next try; submit_iteration only names one.
- Later replies on this comment come to this thread. Act on the ones that ask for something; a thanks or an OK needs no answer.
- The whole thread, the pinned element and the annotated screenshot: get_comment {{comment.id}}.

Learned something the next task would otherwise rediscover the hard way (a setup step, an app quirk, a wait that works)? Save it in a sentence with remember (task_id {{task.id}}; without MCP: `vibeboard memory add --task {{task.id}} "<note>"`). Not progress, never credentials, nothing the memory says already.
