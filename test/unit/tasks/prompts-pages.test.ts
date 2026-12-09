// The prompts of the pages work: explore's budget and frontier, init, the pinned element line, the
// production-data warning, and the footers old overrides get.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { PromptVars } from "../../../src/core/context.ts";
import type { ComponentTarget, ElementTarget, PromptName } from "../../../src/shared/types.ts";
import { componentChain, describeComponent, describeElement } from "../../../src/tasks/naming.ts";
import { withFooters } from "../../../src/tasks/prompts-service.ts";
import { renderTemplate } from "../../../src/tasks/template.ts";
import { PRODUCTION_DATA } from "../../../src/tasks/vars.ts";

const template = (name: PromptName): string => readFileSync(new URL(`../../../src/tasks/prompts/${name}.md`, import.meta.url), "utf8").trim();

const common: PromptVars = {
  project: { name: "Demo", slug: "demo", root: "/repo" },
  task: { id: "tsk_1", number: 3, branch: "vibeboard/explore-3", target: "main" },
  vibeboard: { origin: "http://127.0.0.1:4747", cli: "vibeboard capture --task tsk_1" },
  apps: [{ id: "web", title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" }],
  accounts: [],
  memory: [],
  productionData: "",
};

test("every prompt that starts or heals work carries the production-data warning when the setup says so", () => {
  for (const name of ["comment", "ask", "explore", "new-flow", "split-flow", "fix-flow", "heal", "regression", "init"] as PromptName[]) {
    const body = template(name);
    assert.match(body, /\{\{#if productionData\}\}/, name);
    const text = withFooters(name, body, renderTemplate(body, { ...common, productionData: PRODUCTION_DATA, budget: 20 }), { ...common, productionData: PRODUCTION_DATA, budget: 20 });
    assert.equal(text.split("Production data:").length - 1, 1, `${name}: once, not twice`);
    assert.doesNotMatch(renderTemplate(body, common), /Production data:/, `${name}: not without it`);
  }
});

test("an override that predates the variables still gets the budget and the production warning", () => {
  const vars = { ...common, productionData: PRODUCTION_DATA, budget: 15 };
  const old = "Explore {{project.name}}: write flows.";
  const text = withFooters("explore", old, renderTemplate(old, vars), vars);
  assert.match(text, /^Explore Demo: write flows\.\n\nProduction data: /);
  assert.match(text, /Budget: capture at most 15 new screens/);
  assert.match(text, /report_frontier/);
  const withBudget = "Explore at most {{budget}} screens.";
  assert.doesNotMatch(withFooters("explore", withBudget, renderTemplate(withBudget, vars), vars), /Budget: capture/);
  assert.doesNotMatch(withFooters("ask", old, "x", { ...common, budget: 15 }), /Budget/, "only explore has a budget");
});

test("the explore prompt has the budget, the frontier items first, the roles and the other environments", () => {
  const text = renderTemplate(template("explore"), {
    ...common,
    request: "",
    budget: 12,
    frontier: [{ id: "fr_1", app: "web", role: "admin", route: "/admin/billing", title: "Billing", reason: "Money moves here", priority: 70 }],
    roles: [
      { id: "public", title: "Public", description: "Signed out", public: true, home: "", signIn: "", accountHint: "" },
      { id: "admin", title: "Admin", description: "Runs the gym", public: false, home: "/admin", signIn: "email + password at /login", accountHint: "" },
    ],
    rolesOnly: false,
    environment: { title: "main", branch: "main", url: "" },
    environments: [{ title: "Production", branch: "production", production: true, url: "" }],
    flows: [],
    playwright: true,
    helpers: { shotTs: "export async function shot() {}", shotPath: "e2e/vibeboard.ts" },
  });
  assert.match(text, /for the main environment \(branch main\)/);
  assert.match(text, /capture at most 12 new screens/);
  assert.match(text, /Capture these first[^\n]*\n- Billing: \/admin\/billing \(admin, app web\)\. Money moves here/);
  assert.match(text, /- Public \(public\): Signed out\n- Admin \(admin\): Runs the gym · lands on \/admin · sign-in: email \+ password at \/login\n/);
  assert.match(text, /- Production: branch production \(production\)/);
  assert.match(text, /screen_text/);
  assert.match(text, /vibeboard frontier add --task tsk_1/);
  assert.doesNotMatch(text, /\{\{|\}\}/);
});

test("the init prompt is read-only and says how to submit", () => {
  const text = renderTemplate(template("init"), { ...common, baseBranch: "main", submitCli: "vibeboard setup submit --task tsk_1 <file.json>", current: {} });
  assert.match(text, /read-only/);
  assert.match(text, /do not edit, create or delete files/);
  assert.match(text, /git branch -a/);
  assert.match(text, /Never copy a password/);
  assert.match(text, /submit_setup \(task_id tsk_1\)/);
  assert.match(text, /vibeboard setup submit --task tsk_1 <file\.json>/);
  assert.doesNotMatch(text, /The setup ran before/);
  assert.doesNotMatch(text, /\{\{|\}\}/);
});

const target: ElementTarget = {
  selector: '[data-testid="save"]',
  tag: "button",
  role: "button",
  name: "Save changes",
  text: "Save changes",
  testId: "save",
  component: ["Button", "Form", "SettingsPage", "App"],
  source: "src/settings/Form.tsx:42",
  box: { x: 10, y: 20, w: 30, h: 5 },
  styles: { color: "rgb(255, 255, 255)", "background-color": "rgb(37, 99, 235)", "font-size": "14px", "font-weight": "600", padding: "8px 12px", "border-radius": "6px" },
};

test("a pinned element is one short line: selector, what it is, components, source, a few styles", () => {
  const line = describeElement(target);
  assert.equal(line, '`[data-testid="save"]` · button "Save changes" testid save · component SettingsPage > Form > Button · source src/settings/Form.tsx:42 · color: rgb(255, 255, 255); background-color: rgb(37, 99, 235); font-size: 14px; font-weight: 600; padding: 8px 12px');
  assert.ok(line.length < 400, "about 100 tokens");
  assert.equal(describeElement(null), "");
});

test("the comment prompt has the element line, and says where a shot from another environment came from", () => {
  const vars: PromptVars = {
    ...common,
    comment: { id: "cmt_1", number: 4, text: "Make it green", author: "Owner" },
    screen: { id: "settings", title: "Settings", route: "", version: "" },
    flow: {},
    app: { title: "Web", platform: "web" },
    screenshot: { path: "/img.png", annotated: true },
    pin: { x: 12, y: 20, where: "12% across, 20% down the screenshot (top left)", element: describeElement(target) },
    annotations: [],
    attachments: [],
    replies: [],
    otherComments: [],
    shot: { branch: "staging", head: "abc1234", dirty: false },
    environment: { title: "Staging", branch: "staging" },
  };
  const text = renderTemplate(template("comment"), vars);
  assert.match(text, /Pin: 12% across[^\n]*\nElement: `\[data-testid="save"\]` · button/);
  assert.match(text, /Captured on the Staging environment page \(branch staging\)\. Your worktree starts from main instead/);
  assert.doesNotMatch(text, /Your worktree starts from exactly that state/);
  const plain = renderTemplate(template("comment"), { ...vars, environment: {} });
  assert.match(plain, /Captured from branch staging\. Your worktree starts from exactly that state/);
});

const card: ComponentTarget = {
  name: "StatCard",
  source: "src/results/StatCard.tsx:42:7",
  chain: [
    { name: "StatCard", source: "src/results/StatCard.tsx:42:7" },
    { name: "Results", source: "src/results/Results.tsx:12:3" },
    { name: "App", source: "src/App.tsx:8:5" },
  ],
  instances: [],
  instanceCount: 3,
  scope: "type",
};

test("describeComponent names the component, its file, its owners outermost first and its elements on the screen", () => {
  assert.equal(componentChain(card), "App > Results > StatCard");
  assert.equal(describeComponent(card), "StatCard (every instance) · source src/results/StatCard.tsx:42:7 · in App > Results > StatCard · 3 elements on this screen");
  assert.equal(describeComponent({ ...card, scope: "instance", source: null, chain: [card.chain[0]], instanceCount: 1 }), "StatCard · 1 element on this screen");
  assert.equal(describeComponent(null), "");
});

test("the comment prompt has the component line when the comment is about a component, and none otherwise", () => {
  const vars: PromptVars = {
    ...common,
    comment: { id: "cmt_1", number: 4, text: "Tighter cards", author: "Owner" },
    screen: { id: "results", title: "Results", route: "", version: "" },
    flow: {},
    app: { title: "Web", platform: "web" },
    screenshot: { path: "/img.png", annotated: true },
    pin: { x: 12, y: 20, where: "12% across, 20% down the screenshot (top left)", element: "`button` · button" },
    component: { name: card.name, source: card.source, chain: componentChain(card), instances: 3, only: true, description: describeComponent(card) },
    annotations: [],
    attachments: [],
    replies: [],
    otherComments: [{ id: "cmt_2", number: 5, screen: "results", device: "", text: "Same here", element: "", component: describeComponent({ ...card, scope: "instance" }) }],
    shot: { branch: "main", head: "abc1234", dirty: false },
    environment: {},
  };
  const text = renderTemplate(template("comment"), vars);
  assert.match(text, /\nElement: `button` · button\nComponent: StatCard \(every instance\) · source src\/results\/StatCard\.tsx:42:7 · in App > Results > StatCard · 3 elements on this screen \(about the component as a whole: change it where it is written, and check every place it renders\)\n/);
  assert.match(text, /comment #5[^\n]*: Same here\n  Component: StatCard · source/);
  const plain = renderTemplate(template("comment"), { ...vars, component: {}, otherComments: [] });
  assert.doesNotMatch(plain, /Component:/);
});
