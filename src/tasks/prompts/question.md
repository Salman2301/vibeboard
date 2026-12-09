Question about {{project.name}}, asked from the vibeboard board by {{author}} (vibeboard thread #{{task.number}}, task id {{task.id}}). You work in the project's main checkout, read-only.

Question:
{{request}}
{{#if context}}
Attached from the board (what the question is about; read it first):
{{#each context}}
{{this.text}}
{{/each}}{{/if}}{{#if images}}
Images attached: {{#each images}}{{this.name}}{{#unless @last}}, {{/unless}}{{/each}}.
{{/if}}
Answer the question; do not edit files. Read the code and the screens it points at, then reply in a few plain sentences. Name files as `path:line` and screens as @screen-id. If the answer needs a change, say what you would change and where, and stop: {{author}} can turn the question into a change.

Do not run the capture tool, commit, push, install dependencies or start servers. Nothing you do is captured.
{{#if accounts}}
Never sign up an account or guess credentials.
{{/if}}{{#if productionData}}
{{productionData}}
{{/if}}{{#if memory}}
Project memory (what the owner and earlier threads learned about this project):
{{#each memory}}- {{this.text}}
{{/each}}{{/if}}{{#if instructions}}
Project instructions:
{{instructions}}
{{/if}}
