Build task for {{project.name}}, started from the vibeboard design canvas by {{author}} (vibeboard thread #{{task.number}}, task id {{task.id}}). Your worktree starts from {{task.target}} as it is now, on branch {{task.branch}}.

Build these designed screens into the real app{{#if design.scopeFull}}, with everything behind them: the screens, the API, the database and the wiring between them{{else}}: the screens only, with sample data in the code and no backend changes{{/if}}.
{{#if request}}
Notes from {{author}}:
{{request}}
{{/if}}
Frames ({{design.count}}). The HTML is the design: match its layout, spacing, type, colours and copy. Read a frame again, with its node ids and its rendered image, with the vibeboard tool design_read_frame (project {{project.slug}}, frame id).
{{#each design.frames}}
## {{this.name}} — screen `{{this.screenId}}`
Frame {{this.id}} · {{this.platform}} · {{this.deviceLabel}} ({{this.width}}×{{this.height}}){{#if this.route}} · route {{this.route}}{{/if}}{{#if this.start}} · first screen of the flow{{/if}}
App: {{#if this.appId}}{{this.appTitle}} ({{this.appId}}, {{this.runner}} flows in {{this.flowsDir}}/){{else}}none of the project's apps runs on {{this.platform}}: see step 6{{/if}}
{{#if this.notes}}Screen notes: {{this.notes}}
{{/if}}{{#if this.links}}Navigation:
{{#each this.links}}- {{this.from}} → {{this.to}} ({{this.transition}})
{{/each}}{{/if}}{{#if this.specs}}What elements do and show:
{{#each this.specs}}- {{this.name}}{{#if this.component}} [component {{this.component}}]{{/if}}:{{#if this.role}} {{this.role}}.{{/if}}{{#if this.action}} Does: {{this.action}}.{{/if}}{{#if this.data}} Shows: {{this.data}}.{{/if}}{{#if this.notes}} {{this.notes}}{{/if}}
{{/each}}{{/if}}{{#if this.components}}Project components it uses: {{this.components}}
{{/if}}
````html
{{this.html}}
````
{{#if this.htmlTruncated}}(HTML cut here: read the rest with design_read_frame.)
{{/if}}{{/each}}{{#if context}}
Attached from the board:
{{#each context}}
{{this.text}}
{{/each}}{{/if}}{{#if images}}
Images attached (the frames as the canvas rendered them): {{#each images}}{{this.name}}{{#unless @last}}, {{/unless}}{{/each}}.
{{/if}}
Apps:
{{#each apps}}- {{this.title}} ({{this.id}}): {{this.platform}}, {{this.runner}} flows in {{this.flowsDir}}/
{{/each}}
How to work on it:
1. Read the code first: the stack, the router, the design system (tokens, shared components), {{#if design.scopeFull}}the API layer and the database (schema, migrations, seeds), {{/if}}and the e2e flows. Build inside what is there. Use the project's components where a design element names one (data-component) or plainly is one, and its tokens instead of raw values.
2. Make each frame a real screen at its route, with the navigation the frames link (data-link-to). Match the design closely; where the design and the code's conventions disagree on a detail, follow the design and say so at the end.{{#if design.scopeFull}}
3. Backend: from the data-data and data-action notes, design the data model, then add the database schema and a migration, seed data that makes every screen look like its design, and the API (or server actions) the screens call. Use the project's existing backend and database; if it has none, add the smallest one that fits its stack, and say what you added. Wire the screens to it with loading, empty and error states, and validate what forms send.{{else}}
3. No backend: put the sample data the design shows in the screen's code, shaped like the data an API would return, so a later build can swap it for real calls.{{/if}}
4. Check it.{{#if typecheck}} Typecheck with `{{typecheck}}` and fix every error you caused.{{/if}} Every frame needs an e2e flow that reaches its screen and takes a screenshot named exactly after its screen id (Playwright: `await shot(page, testInfo, "<screen-id>")`; Maestro: `takeScreenshot: <screen-id>`). Write or extend the flows, register new ones with add_flow, then call the vibeboard tool capture (task_id {{task.id}}, screens [{{design.screenIds}}]) and wait_run with the run id it returns{{#if devices}} (devices: {{devices}}){{/if}}. Without MCP: `{{vibeboard.cli}}`.
5. Compare each screenshot with its frame (design_read_frame gives the design's image). Fix what differs and capture again, up to three rounds.
6. A frame whose platform has no app in this project: if the notes ask for a new app, scaffold it in the project's style, register it in vibeboard.config.json with its flows, and build the frame there; otherwise build the rest and list that frame under "Not built:" with the reason.
7. Finish with what you built (screens, routes{{#if design.scopeFull}}, tables, endpoints{{/if}}), how you checked it, and each screen as @screen-id. If a capture failed, say so under "Not on the board yet:" with the exact reason.

Verify only through capture: never use simulator, emulator or device tools, never take screenshots by hand, never start your own Metro or dev server for screenshots. vibeboard captures your worktree when your turn ends; that capture becomes the next try on the board.
{{#if station}}{{station}}{{else}}Do not install dependencies or add test tools for capture: vibeboard syncs your worktree into its own warm checkout, with the dependencies installed, and captures there. Install in your worktree only when you add a dependency the build needs or for a typecheck or tests, in the foreground, and never while a capture runs.{{/if}}
Do not commit, push or merge: {{author}} reviews the tries and applies one.
Mention screens as @screen-id; the board turns them into links.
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
When you learn something about this project that the next task would otherwise rediscover the hard way, save it in a sentence or two with the vibeboard tool remember (task_id {{task.id}}). Not what you changed, not progress, never credentials, nothing the project memory says already.
