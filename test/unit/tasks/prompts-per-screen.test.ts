// The flow-writing prompts ask for one flow per target screen (docs/plans/screen-flows-and-store.md), its roles as
// variants of that one flow, and every variable a built-in template uses is documented in the Prompts editor
// (./prompt-meta.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { PromptVars } from "../../../src/core/context.ts";
import type { PromptName } from "../../../src/shared/types.ts";
import { PROMPT_NAMES } from "../../../src/shared/types.ts";
import { PROMPT_META } from "../../../src/tasks/prompt-meta.ts";
import { renderTemplate } from "../../../src/tasks/template.ts";

const template = (name: PromptName): string => readFileSync(new URL(`../../../src/tasks/prompts/${name}.md`, import.meta.url), "utf8").trim();

const vars: PromptVars = {
  project: { name: "Demo" },
  task: { id: "tsk_1", number: 3, target: "main" },
  vibeboard: { cli: "vibeboard capture --task tsk_1" },
  apps: [{ id: "web", title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" }],
  app: { id: "web", title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" },
  request: "the billing page",
  budget: 10,
  environment: { title: "main", branch: "main" },
  flows: [{ path: "e2e/settings.spec.ts", app: "web", name: "Settings", screens: "home, settings", target: "settings" }],
  playwright: true,
  maestro: false,
  helpers: { shotPath: "e2e/vibeboard.ts", shotTs: "export async function shot() {}" },
  accounts: [{ id: "member", title: "Member", emailVar: "MEMBER_EMAIL", passwordVar: "MEMBER_PASSWORD", ready: true }],
  memory: [],
};

test("explore and new-flow ask for one flow per target screen, named after it, sharing the sign-in", () => {
  for (const name of ["explore", "new-flow"] as PromptName[]) {
    const text = renderTemplate(template(name), vars);
    assert.match(text, /one flow per target screen: a flow reaches one screen, and its last screenshot is that screen \(its target\)/, name);
    assert.match(text, /named after its screen id \(Playwright: `[\w<>-]+\.spec\.ts`\)/, name);
    assert.match(text, /- e2e\/settings\.spec\.ts \(web\): Settings — targets settings/, `${name}: existing flows show their target`);
    assert.match(text, /write no flow for a screen one of them targets/, name);
    assert.match(text, /Take a screenshot of a screen on the way only when the board does not have it yet/, name);
    assert.match(text, /signIn\(page, "<role>", login\)/, `${name}: the helper's signIn with the app's shared login`);
    assert.match(text, /`login\(page, \{ email, password \}\)`/, `${name}: the app's sign-in steps written once`);
    assert.match(text, /write ONE flow per screen, signed in as the least-privileged role that can reach it \(its base role\)/, `${name}: roles are variants`);
    assert.match(text, /`\/\/ vibeboard-roles: member, admin`/, `${name}: the roles header`);
    assert.match(text, /`await expectAccess\(page, <a locator that proves the target screen is shown>\)` right before the target screenshot/, `${name}: no access`);
    assert.match(text, /reads MEMBER_EMAIL and MEMBER_PASSWORD/, `${name}: the accounts block names the env vars`);
    assert.doesNotMatch(text, /one flow per role and screen|`owner-dashboard`/, `${name}: no role prefixes any more`);
    assert.doesNotMatch(text, /one flow per (user )?journey|role and journey/i, name);
    assert.doesNotMatch(text, /\{\{|\}\}/, name);
  }
  assert.match(renderTemplate(template("explore"), vars), /Each new screen is a new flow, so that is also at most 10 new flows/);
  assert.match(renderTemplate(template("explore"), vars), /A screen's role variants \(the same screen seen as another role\) are not new screens: they do not count/);
});

test("a Maestro flow names the base role's variables in the flow file and lists its roles in a YAML header", () => {
  for (const name of ["explore", "new-flow", "split-flow"] as PromptName[]) {
    const text = renderTemplate(template(name), { ...vars, playwright: false, maestro: true, flow: { path: ".maestro/j.yaml", name: "J", roles: "" }, screens: [], helpers: { launchPath: ".maestro/vibeboard/launch.yaml", launchYaml: "appId: x" } });
    assert.match(text, /`- runFlow: \{ file: shared\/sign-in\.yaml, env: \{ EMAIL: \$\{MEMBER_EMAIL\}, PASSWORD: \$\{MEMBER_PASSWORD\} \} \}`/, name);
    assert.match(text, /`# vibeboard-roles: member, admin`/, name);
    assert.doesNotMatch(text, /signIn\(page|expectAccess/, `${name}: no Playwright helpers for a Maestro app`);
  }
});

test("every variable a built-in template uses is documented for the Prompts editor", () => {
  for (const name of PROMPT_NAMES) {
    const documented = PROMPT_META[name].variables.map((v) => v.name);
    const used = new Set<string>();
    for (const match of template(name).matchAll(/\{\{\s*(?:#(?:if|unless|each)\s+)?([\w.@]+)\s*\}\}/g)) {
      // Loop items (this.x) and loop meta (@index) are not variables of their own.
      if (!match[1].startsWith("this") && !match[1].startsWith("@") && match[1] !== "else") used.add(match[1]);
    }
    const missing = [...used].filter((path) => !documented.some((d) => d === path || d.startsWith(`${path}.`)));
    assert.deepEqual(missing, [], `${name}.md uses variables prompt-meta.ts does not list`);
  }
});
