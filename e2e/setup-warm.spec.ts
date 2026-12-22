// The warm-up on the setup page (decision 38 of docs/plans/core-flow-redesign.md): Get started step 5 "Warm table
// ready" and its "Opens at: … · Change" line, the Change dialog (picks in order, one per table; a toggle per role a
// screen can be opened as; Save, Use the default, Cancel), and where a held warm session shows (Tables, Runs,
// Settings) and where it must not (the active-run counts).
//
// Pulse (the seeded project) has no roles and is only read here. Everything that writes uses its own project,
// "Warm lab", made in beforeAll through the owner API from a copy of examples/demo-web in a temp folder: two roles
// (admin with a saved sign-in, member without), an Admin panel flow signing in as admin, a Member settings flow
// signing in as member with `vibeboard-roles: member, admin`, and the public Sign in flow. Its warm-ups are real:
// headless browser sessions on the fixture's web tables (main checkout as it is: no warm checkouts). afterAll ends
// its sessions, stops its dev server, archives the project and removes the folder.
//
// One test stubs GET /api/p/:project/warm (page.route): "two apps each get their own line" (the fixture has one web
// app). Every other assertion runs against the daemon.
//
// Tests named "U<n>: …" guard bugs found by the UI testers (fixed; each test checks the right behaviour).
//   VIBEBOARD_BASE_URL=http://127.0.0.1:<port> npx playwright test -c e2e/playwright.config.ts e2e/setup-warm.spec.ts
// VIBEBOARD_E2E_EVIDENCE=<dir> also saves screenshots there.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, request, test, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { openSetup, setupCard } from "./setup-page.ts";
import { PROJECT, prepare, waitForApp } from "./vibeboard.ts";

test.describe.configure({ mode: "serial" });

const REPO = fileURLToPath(new URL("..", import.meta.url));
const EVIDENCE = process.env.VIBEBOARD_E2E_EVIDENCE ?? null;

interface Pick {
  screenId: string;
  role: string | null;
}
interface WarmScreensJson {
  app: string;
  title: string;
  chosen: (Pick & { title: string; roleTitle: string | null; flowId: string })[];
  defaults: (Pick & { title: string })[];
  isDefault: boolean;
  note: string | null;
}
interface WarmStatusJson {
  screens: WarmScreensJson[];
  devices: { state: string; screenId: string; role: string | null; runId: string | null; tableName: string | null; reason: string | null }[];
}

let api: APIRequestContext;
let labDir: string;
let lab: { id: string; slug: string };

const LAB_FLOWS: Record<string, string> = {
  // Slow on purpose: its warm replay stays "starting" long enough for the checklist (polled every 3 s) to show it.
  "e2e/admin.spec.ts": `// vibeboard: Admin panel
import { test } from "@playwright/test";
import { shot } from "./vibeboard";

test("Admin panel", async ({ page }, testInfo) => {
  await page.goto("/login");
  await page.fill("#email", process.env.ADMIN_EMAIL ?? "");
  await page.fill("#password", process.env.ADMIN_PASSWORD ?? "");
  await page.getByTestId("submit").click();
  await page.waitForTimeout(8000);
  await shot(page, testInfo, "admin-panel");
});
`,
  "e2e/settings.spec.ts": `// vibeboard: Member settings
// vibeboard-roles: member, admin
import { test } from "@playwright/test";
import { shot } from "./vibeboard";

test("Member settings", async ({ page }, testInfo) => {
  await page.goto("/login");
  await page.fill("#email", process.env.MEMBER_EMAIL ?? "");
  await page.fill("#password", process.env.MEMBER_PASSWORD ?? "");
  await page.getByTestId("submit").click();
  await shot(page, testInfo, "dashboard");
  await page.getByTestId("settings").click();
  await shot(page, testInfo, "settings");
});
`,
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

async function json<T>(res: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
  if (!res.ok()) throw new Error(`${res.url()} answered ${res.status()}: ${await res.text()}`);
  return (await res.json()) as T;
}

const warmStatus = async (): Promise<WarmStatusJson> => json(await api.get(`/api/p/${lab.slug}/warm`));
const setPicks = async (screens: Pick[]): Promise<WarmStatusJson> => json(await api.put(`/api/p/${lab.slug}/warm/screens`, { data: { app: "web", screens } }));

async function endLabSessions(): Promise<void> {
  const runs = await json<{ id: string; projectId: string; trigger: string }[]>(await api.get("/api/runs?active=1"));
  for (const r of runs.filter((r) => r.projectId === lab.id)) await api.post(`/api/runs/${r.id}/cancel`);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const left = await json<{ projectId: string }[]>(await api.get("/api/runs?active=1"));
    if (!left.some((r) => r.projectId === lab.id)) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function evidence(page: Page, testInfo: TestInfo, name: string, target?: Locator): Promise<void> {
  const path = EVIDENCE ? join(EVIDENCE, `${name}.png`) : testInfo.outputPath(`${name}.png`);
  if (EVIDENCE) mkdirSync(EVIDENCE, { recursive: true });
  if (target) await target.screenshot({ path });
  else await page.screenshot({ path });
}

test.beforeAll(async ({}, testInfo) => {
  const baseURL = testInfo.project.use.baseURL as string;
  api = await request.newContext({ baseURL });
  const port = Number(new URL(baseURL).port);
  labDir = mkdtempSync(join(tmpdir(), "vibeboard-warm-lab-"));
  const app = join(labDir, "app");
  cpSync(join(REPO, "examples", "demo-web"), app, { recursive: true, filter: (src) => !/[/\\](node_modules|test-results|playwright-report)([/\\]|$)/.test(src) });
  const configPath = join(app, "vibeboard.config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.name = "Warm lab";
  // The demo's dev server ports, away from the owner's daemon's (4500-4599), as seed.mjs picks them.
  config.services.web.port = { range: port >= 4800 && port <= 4899 ? [port + 100, 4999] : [4900, 4999] };
  config.accounts = { admin: { title: "Admin" }, member: { title: "Member" } };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  for (const [file, text] of Object.entries(LAB_FLOWS)) writeFileSync(join(app, file), text);
  git(app, "init", "-q", "-b", "main");
  git(app, "config", "user.name", "Warm Lab");
  git(app, "config", "user.email", "lab@example.com");
  git(app, "config", "commit.gpgsign", "false");
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "Warm lab");
  const project = await json<{ id: string; slug: string }>(await api.post("/api/projects", { data: { root: app, name: "Warm lab" }, timeout: 120_000 }));
  lab = { id: project.id, slug: project.slug };
  await json(await api.put(`/api/p/${lab.slug}/accounts/admin`, { data: { email: "admin@example.com", password: "admin-pass" } }));
});

test.afterAll(async () => {
  if (lab) {
    await endLabSessions().catch(() => undefined);
    await api.post("/api/devservers/stop", { data: { checkout: join(labDir, "app") } }).catch(() => undefined);
    await api.delete(`/api/p/${lab.slug}`).catch(() => undefined);
  }
  await api?.dispose();
  if (labDir) rmSync(labDir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ helpers

const warmRow = (page: Page): Locator => setupCard(page, "start").locator("li.onb__row", { hasText: "Warm table ready" });
const opensAt = (page: Page): Locator => warmRow(page).locator(".onb__opens").first();
const dialog = (page: Page): Locator => page.getByRole("dialog", { name: /^Where .* opens$/ });
const picked = (page: Page): Locator => dialog(page).getByRole("region", { name: "Picked, in order" }).getByRole("listitem");
/** A screen's toggle group in the dialog (chips), under its lane (fieldset legend). */
const chips = (page: Page, lane: string, screen: string): Locator => dialog(page).getByRole("group", { name: lane, exact: true }).getByRole("group", { name: screen, exact: true });
/** A chip by the role it opens as (its accessible name starts with the label). */
const chip = (page: Page, lane: string, screen: string, label: string): Locator => chips(page, lane, screen).getByRole("button", { name: new RegExp(`^${label}`) });

async function openLab(page: Page): Promise<void> {
  await openSetup(page, "start", lab.slug);
  await expect(opensAt(page)).toBeVisible();
}

async function openDialog(page: Page, app = "Web app"): Promise<void> {
  await warmRow(page).getByRole("button", { name: `Change where ${app} opens` }).click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).locator(".skeleton-text")).toHaveCount(0);
}

const pickedTexts = async (page: Page): Promise<string[]> => (await picked(page).allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());

/** No element of `root` sticks out of it sideways, and the page does not scroll sideways. */
async function expectNoOverflow(page: Page, root: Locator): Promise<void> {
  const out = await root.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const bad: string[] = [];
    for (const c of el.querySelectorAll<HTMLElement>("*")) {
      const b = c.getBoundingClientRect();
      if (!b.width || !b.height) continue;
      if (b.left < box.left - 1 || b.right > box.right + 1) bad.push(`${c.className || c.tagName} [${Math.round(b.left)}, ${Math.round(b.right)}] outside [${Math.round(box.left)}, ${Math.round(box.right)}]`);
    }
    return { bad, page: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
  expect(out.bad, "elements outside their container").toEqual([]);
  expect(out.page, "the page scrolls sideways").toBeLessThanOrEqual(0);
}

/** Polls the checklist (the card reloads itself) until the warm row is in `state`. */
async function expectWarmState(page: Page, state: "todo" | "running" | "done" | "failed", timeout = 45_000): Promise<void> {
  await expect(warmRow(page)).toHaveClass(new RegExp(`\\bis-${state}\\b`), { timeout });
}

// ------------------------------------------------------------------ Pulse: no roles

test("Pulse (no roles) opens at its login screen by default", async ({ page }, testInfo) => {
  await openSetup(page, "start", PROJECT);
  const row = warmRow(page);
  await expect(row).toHaveClass(/\bis-todo\b/);
  await expect(row.getByRole("button", { name: "Prepare: Warm table ready" })).toBeVisible();
  await expect(row.locator(".onb__opens")).toHaveText(/^Opens at: Login\s*·\s*Change$/);
  await openDialog(page);
  await expect(dialog(page)).toContainText("A warm-up opens a device at each pick, in this order");
  expect(await pickedTexts(page)).toEqual(["table 1 Login Default"]);
  // A public flow's screens are checkboxes ("Signed out"); the default one is ticked.
  const lane = dialog(page).getByRole("group", { name: "Sign in", exact: true });
  await expect(lane.getByRole("checkbox", { name: /^Login/ })).toBeChecked();
  await expect(lane.getByRole("checkbox", { name: /^Home/ })).not.toBeChecked();
  await expect(dialog(page).getByRole("button", { name: "Use the default" })).toBeDisabled();
  await evidence(page, testInfo, "pulse-dialog");
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
});

// ------------------------------------------------------------------ Warm lab: roles

test("the default is one signed-in device per role, each toggle from every live flow reaching the screen", async ({ page }, testInfo) => {
  await openLab(page);
  await expect(opensAt(page)).toHaveText(/^Opens at: Admin panel as Admin, Dashboard as Member\s*·\s*Change$/);
  // P8: the next line warns, before Prepare, that a pick will be skipped for want of a sign-in.
  await expect(warmRow(page).locator(".onb__opens-warn")).toHaveText("Needs a sign-in for Member: Dashboard as Member");
  await evidence(page, testInfo, "lab-card-default", setupCard(page, "start"));
  await openDialog(page);
  expect(await pickedTexts(page)).toEqual(["table 1 Admin panel as Admin Default", "table 2 Dashboard as Member no sign-in saved Default"]);
  await expect(picked(page).getByRole("button", { name: "Remove Admin panel as Admin" })).toBeVisible();
  await expect(picked(page).getByRole("button", { name: "Remove Dashboard as Member" })).toBeVisible();

  // Lanes in board order; each screen once, under the flow the daemon replays to reach it.
  await expect(dialog(page).locator("legend")).toHaveText(["Admin panel", "Member settings", "Sign in"]);
  // Admin panel: the admin flow's own role, and member as a variant over it.
  await expect(chips(page, "Admin panel", "Admin panel").getByRole("button")).toHaveCount(2);
  await expect(chip(page, "Admin panel", "Admin panel", "Admin")).toHaveAttribute("aria-pressed", "true");
  await expect(chip(page, "Admin panel", "Admin panel", "Member")).toHaveAttribute("aria-pressed", "false");
  // Settings: member's own flow (no "Signed out"), admin as a variant.
  await expect(chips(page, "Member settings", "Settings").getByRole("button")).toHaveCount(2);
  await expect(chips(page, "Member settings", "Settings").getByRole("button", { name: /^Signed out/ })).toHaveCount(0);
  // Dashboard: its home flow is public (Signed out), and the member flow reaches it too (a chip per role).
  await expect(chips(page, "Sign in", "Dashboard").getByRole("button")).toHaveCount(3);
  await expect(chip(page, "Sign in", "Dashboard", "Signed out")).toHaveAttribute("aria-pressed", "false");
  await expect(chip(page, "Sign in", "Dashboard", "Member")).toHaveAttribute("aria-pressed", "true");
  // Public screens only the public flow reaches are checkboxes.
  await expect(dialog(page).getByRole("group", { name: "Sign in", exact: true }).getByRole("checkbox")).toHaveCount(2);

  // "no sign-in saved" marks every Member chip (member has none), and every Admin variant over the member flow
  // (it needs member's sign-in too, U4); never Admin over its own flow.
  await expect(dialog(page).locator(".warm-dialog__chip", { hasText: "no sign-in saved" })).toHaveCount(5);
  await expect(chip(page, "Admin panel", "Admin panel", "Admin")).not.toContainText("no sign-in saved");
  // The Default badge sits on the default picks' chips; their order shows on them too.
  await expect(chip(page, "Admin panel", "Admin panel", "Admin")).toContainText("Default");
  await expect(chip(page, "Admin panel", "Admin panel", "Admin")).toContainText("table 1");
  await expect(chip(page, "Sign in", "Dashboard", "Member")).toContainText("table 2");
  await expect(dialog(page).getByRole("button", { name: "Use the default" })).toBeDisabled();
  await evidence(page, testInfo, "lab-dialog-default");
  await page.keyboard.press("Escape");
});

test("U1: a chip's role, its Default badge, 'no sign-in saved' and 'table N' are spaced and read apart", async ({ page }, testInfo) => {
  await openLab(page);
  await openDialog(page);
  await evidence(page, testInfo, "U1-chips", dialog(page));
  // Accessible names: a screen reader reads "Member, no sign-in saved", never "Memberno sign-in saved".
  await expect(chip(page, "Member settings", "Settings", "Member")).toHaveAccessibleName(/^Member\W+no sign-in saved$/);
  // On screen: a gap between the role and the hint, and between the hint and "table N".
  const gaps = await chip(page, "Sign in", "Dashboard", "Member").evaluate((el) => {
    const parts = [...el.childNodes].filter((n) => (n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) || (n instanceof HTMLElement && n.textContent?.trim()));
    const rect = (n: ChildNode) => {
      const r = document.createRange();
      r.selectNodeContents(n);
      return r.getBoundingClientRect();
    };
    const out: { between: string; px: number }[] = [];
    for (let i = 1; i < parts.length; i++) out.push({ between: `${parts[i - 1].textContent?.trim()} | ${parts[i].textContent?.trim()}`, px: Math.round(rect(parts[i]).left - rect(parts[i - 1]).right) });
    return out;
  });
  for (const g of gaps) expect(g.px, `gap between ${g.between}`).toBeGreaterThanOrEqual(4);
});

test("picks keep the order they are made in, a screen can be picked as two roles, and Save round-trips", async ({ page }, testInfo) => {
  await openLab(page);
  await openDialog(page);
  // Remove the second default pick, then pick: Dashboard as Admin, Settings as Admin, Home (signed out), Dashboard as Member again.
  await picked(page).getByRole("button", { name: "Remove Dashboard as Member" }).click();
  expect(await pickedTexts(page)).toEqual(["table 1 Admin panel as Admin Default"]);
  await expect(chip(page, "Sign in", "Dashboard", "Member")).toHaveAttribute("aria-pressed", "false");
  await chip(page, "Sign in", "Dashboard", "Admin").click();
  await chip(page, "Member settings", "Settings", "Admin").click();
  await dialog(page).getByRole("checkbox", { name: /^Home/ }).check();
  await chip(page, "Sign in", "Dashboard", "Member").click();
  expect(await pickedTexts(page)).toEqual([
    "table 1 Admin panel as Admin Default",
    "table 2 Dashboard as Admin no sign-in saved",
    "table 3 Settings as Admin no sign-in saved",
    "table 4 Home",
    "table 5 Dashboard as Member no sign-in saved Default",
  ]);
  // The same screen as two roles: both Dashboard chips on, each with its table.
  await expect(chip(page, "Sign in", "Dashboard", "Admin")).toHaveAttribute("aria-pressed", "true");
  await expect(chip(page, "Sign in", "Dashboard", "Admin")).toContainText("table 2");
  await expect(chip(page, "Sign in", "Dashboard", "Member")).toContainText("table 5");
  await expect(chip(page, "Sign in", "Dashboard", "Signed out")).toHaveAttribute("aria-pressed", "false");
  await evidence(page, testInfo, "lab-dialog-picked");

  const put = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith(`/api/p/${lab.slug}/warm/screens`));
  const answer = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/warm/screens"));
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  // What warm-routes.ts accepts: { app, screens: (screenId | { screenId, role })[] }, role a string or null.
  const sent = (await put).postDataJSON();
  expect(sent).toEqual({
    app: "web",
    screens: [
      { screenId: "admin-panel", role: "admin" },
      { screenId: "dashboard", role: "admin" },
      { screenId: "settings", role: "admin" },
      { screenId: "home", role: null },
      { screenId: "dashboard", role: "member" },
    ],
  });
  const res = await answer;
  expect(res.status()).toBe(200);
  const saved = ((await res.json()) as WarmStatusJson).screens[0];
  expect(saved.isDefault).toBe(false);
  expect(saved.chosen.map((c) => [c.screenId, c.role])).toEqual(sent.screens.map((s: Pick) => [s.screenId, s.role]));
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByText("Warm screens of Web app saved")).toBeVisible();
  const line = /^Opens at: Admin panel as Admin, Dashboard as Admin, Settings as Admin, Home, Dashboard as Member\s*·\s*Change$/;
  await expect(opensAt(page)).toHaveText(line);
  await expect(warmRow(page).locator(".onb__opens-warn")).toHaveText("Needs a sign-in for Member: Dashboard as Admin, Settings as Admin, Dashboard as Member");

  // A reload shows the saved choice, in order; unchanged, Save is off and Use the default is on.
  await page.reload();
  await waitForApp(page);
  await expect(opensAt(page)).toHaveText(line);
  await openDialog(page);
  expect(await pickedTexts(page)).toEqual([
    "table 1 Admin panel as Admin Default",
    "table 2 Dashboard as Admin no sign-in saved",
    "table 3 Settings as Admin no sign-in saved",
    "table 4 Home",
    "table 5 Dashboard as Member no sign-in saved Default",
  ]);
  await expect(dialog(page).getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await evidence(page, testInfo, "lab-dialog-reloaded");

  // Use the default: PUT screens [] and the line goes back.
  const reset = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/warm/screens"));
  await dialog(page).getByRole("button", { name: "Use the default" }).click();
  expect((await reset).postDataJSON()).toEqual({ app: "web", screens: [] });
  await expect(page.getByText("Web app opens at its default screens")).toBeVisible();
  await expect(opensAt(page)).toHaveText(/^Opens at: Admin panel as Admin, Dashboard as Member\s*·\s*Change$/);
  expect((await warmStatus()).screens[0].isDefault).toBe(true);
});

test("Cancel, the close button and Escape discard the draft", async ({ page }) => {
  await openLab(page);
  let puts = 0;
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().includes("/warm/")) puts++;
  });
  const before = await opensAt(page).innerText();
  const close: [string, (p: Page) => Promise<void>][] = [
    ["Cancel", (p) => dialog(p).getByRole("button", { name: "Cancel" }).click()],
    ["Close", (p) => dialog(p).getByRole("button", { name: "Close" }).click()],
    ["Escape", (p) => p.keyboard.press("Escape")],
  ];
  for (const [how, dismiss] of close) {
    await openDialog(page);
    await picked(page).getByRole("button", { name: "Remove Admin panel as Admin" }).click();
    await chip(page, "Member settings", "Settings", "Admin").click();
    expect(await pickedTexts(page), how).toEqual(["table 1 Dashboard as Member no sign-in saved Default", "table 2 Settings as Admin no sign-in saved"]);
    await dismiss(page);
    await expect(dialog(page), how).toHaveCount(0);
    expect(await opensAt(page).innerText(), how).toBe(before);
    // Opened again, it starts from what is saved.
    await openDialog(page);
    expect(await pickedTexts(page), how).toEqual(["table 1 Admin panel as Admin Default", "table 2 Dashboard as Member no sign-in saved Default"]);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
  }
  expect(puts).toBe(0);
  expect((await warmStatus()).screens[0].isDefault).toBe(true);
});

test("the dialog works from the keyboard: Tab order, Space and Enter toggle, Escape returns focus", async ({ page }, testInfo) => {
  await openLab(page);
  const change = warmRow(page).getByRole("button", { name: "Change where Web app opens" });
  await change.focus();
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).locator(".skeleton-text")).toHaveCount(0);
  const name = () => page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return "";
    if (el instanceof HTMLInputElement && el.type === "checkbox") return `checkbox ${(el.labels?.[0] ?? el.closest("label"))?.innerText.split("\n")[0].trim() ?? ""}`;
    return (el.getAttribute("aria-label") ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
  });
  // Focus starts inside the dialog; Tab walks it top to bottom and wraps (focus stays in the dialog).
  expect(await name()).toBe("Close");
  const order: string[] = [];
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press("Tab");
    order.push(await name());
  }
  expect(order.map((n) => n.replace(/Default|no sign-in saved|table \d|,/g, "").trim())).toEqual([
    "Remove Admin panel as Admin",
    "Remove Dashboard as Member",
    "Admin", // Admin panel
    "Member",
    "Member", // Settings
    "Admin",
    "checkbox Home",
    "checkbox Login",
    "Signed out", // Dashboard
    "Admin",
    "Member",
    "Cancel", // Use the default is disabled while the default is in use
    "Save",
    "Close",
    "Remove Admin panel as Admin",
  ]);
  // Space and Enter toggle a chip (aria-pressed) and add it last / take it out.
  const settingsAdmin = chip(page, "Member settings", "Settings", "Admin");
  await settingsAdmin.focus();
  await page.keyboard.press("Space");
  await expect(settingsAdmin).toHaveAttribute("aria-pressed", "true");
  expect((await pickedTexts(page)).at(-1)).toBe("table 3 Settings as Admin no sign-in saved");
  await page.keyboard.press("Enter");
  await expect(settingsAdmin).toHaveAttribute("aria-pressed", "false");
  expect(await pickedTexts(page)).toHaveLength(2);
  // Space ticks a checkbox.
  const home = dialog(page).getByRole("checkbox", { name: /^Home/ });
  await home.focus();
  await page.keyboard.press("Space");
  await expect(home).toBeChecked();
  expect((await pickedTexts(page)).at(-1)).toBe("table 3 Home");
  await evidence(page, testInfo, "lab-dialog-keyboard");
  // Escape closes without saving and gives focus back to Change.
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect(change).toBeFocused();
  expect((await warmStatus()).screens[0].isDefault).toBe(true);
});

for (const width of [1440, 390]) {
  test(`the warm row and the dialog fit at ${width} wide`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width > 1000 ? 900 : 844 });
    // A long line: five picks.
    await setPicks([
      { screenId: "admin-panel", role: "admin" },
      { screenId: "dashboard", role: "admin" },
      { screenId: "settings", role: "admin" },
      { screenId: "home", role: null },
      { screenId: "dashboard", role: "member" },
    ]);
    try {
      await openLab(page);
      await warmRow(page).scrollIntoViewIfNeeded();
      await expectNoOverflow(page, warmRow(page));
      // A line longer than the row ends in an ellipsis; its full text is still there.
      await expect(opensAt(page).locator(".onb__opens-text")).toHaveCSS("text-overflow", "ellipsis");
      await expect(warmRow(page).getByRole("button", { name: "Change where Web app opens" })).toBeInViewport();
      await evidence(page, testInfo, `fit-${width}-row`);
      await openDialog(page);
      const box = await dialog(page).boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width + 0.5);
      await expectNoOverflow(page, dialog(page));
      for (const b of ["Use the default", "Cancel", "Save"]) await expect(dialog(page).getByRole("button", { name: b, exact: true })).toBeInViewport();
      // Each picked name fits its row (no clipped text).
      const clipped = await dialog(page).locator(".warm-dialog__pick-name").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
      expect(clipped).toEqual([]);
      await evidence(page, testInfo, `fit-${width}-dialog`);
      await page.keyboard.press("Escape");
    } finally {
      await setPicks([]);
    }
  });
}

test("a role no flow signs in as is named in the default's note", async ({ page }) => {
  await json(await api.put(`/api/p/${lab.slug}/accounts/viewer`, { data: { title: "Viewer" } }));
  try {
    await openLab(page);
    await expect(opensAt(page)).toContainText("Opens at: Admin panel as Admin, Dashboard as Member (Viewer: no flow signs in as it)");
  } finally {
    await api.delete(`/api/p/${lab.slug}/accounts/viewer`);
  }
});

test("two apps each get their own Opens at line and Change (stubbed GET /warm)", async ({ page }) => {
  // STUB: the fixture has one web app; this checks the per-app lines only.
  const real = await warmStatus();
  const web = real.screens[0];
  const stub = {
    ...real,
    screens: [
      web,
      { ...web, app: "ios", platform: "ios", title: "iOS app", chosen: [{ ...web.chosen[0], title: "Login", screenId: "login", role: null, roleTitle: null }], isDefault: true, note: null },
      { ...web, app: "android", platform: "android", title: "Android app", chosen: [], defaults: [], isDefault: true, note: "Android app runs a custom command: no device to warm" },
    ],
  };
  await page.route(`**/api/p/${lab.slug}/warm`, (route) => (route.request().method() === "GET" ? route.fulfill({ json: stub }) : route.continue()));
  await openLab(page);
  const lines = warmRow(page).locator(".onb__opens");
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(0)).toHaveText(/^Web app opens at: Admin panel as Admin, Dashboard as Member\s*·\s*Change$/);
  await expect(lines.nth(1)).toHaveText(/^iOS app opens at: Login\s*·\s*Change$/);
  await expect(lines.nth(2)).toHaveText("Android app opens at: Android app runs a custom command: no device to warm");
  await expect(warmRow(page).getByRole("button", { name: /^Change where/ })).toHaveCount(2);
  await openDialog(page, "iOS app");
  await expect(dialog(page)).toHaveAccessibleName("Where iOS app opens");
});

// ------------------------------------------------------------------ real warm-ups on the fixture's web tables

test("step 5 fails with the reason when a pick's role has no sign-in, and offers Try again", async ({ page }, testInfo) => {
  await setPicks([{ screenId: "dashboard", role: "member" }]);
  await openLab(page);
  await expectWarmState(page, "todo");
  await warmRow(page).getByRole("button", { name: "Prepare: Warm table ready" }).click();
  await expectWarmState(page, "failed");
  await expect(warmRow(page).locator(".onb__reason")).toHaveText("Dashboard needs a sign-in for Member");
  await expect(warmRow(page).getByRole("button", { name: "Try again: Warm table ready" })).toBeVisible();
  await evidence(page, testInfo, "warm-failed", setupCard(page, "start"));
  // Nothing was started: no table holds a warm session.
  expect((await warmStatus()).devices.map((d) => [d.state, d.reason])).toEqual([["skipped", "Dashboard needs a sign-in for Member"]]);
});

test("U4: a variant chip whose base flow's role has no sign-in is marked, and the warm-up skips it", async ({ page }, testInfo) => {
  // Dashboard as Admin is opened over the Member settings flow (member's sign-in under admin's): both are needed.
  await openLab(page);
  await openDialog(page);
  const dashAdmin = chip(page, "Sign in", "Dashboard", "Admin");
  await evidence(page, testInfo, "U4-chip", chips(page, "Sign in", "Dashboard"));
  const marked = await dashAdmin.innerText();
  await page.keyboard.press("Escape");
  await setPicks([{ screenId: "dashboard", role: "admin" }]);
  await page.reload();
  await waitForApp(page);
  await warmRow(page).getByRole("button", { name: /^(Prepare|Try again): Warm table ready$/ }).click();
  await expect
    .poll(async () => (await warmStatus()).devices.map((d) => [d.screenId, d.role, d.state, d.reason]), { timeout: 30_000 })
    .toEqual([["dashboard", "admin", "skipped", "Dashboard needs a sign-in for Member"]]);
  await expectWarmState(page, "failed");
  await expect(warmRow(page).locator(".onb__reason")).toHaveText("Dashboard needs a sign-in for Member");
  // The dialog warned on that chip, as it does on every Member chip.
  expect(marked, "Dashboard's Admin chip").toMatch(/no sign-in saved|member/i);
});

test("step 5 runs, then is done with a device held at the warm screen", async ({ page }, testInfo) => {
  await setPicks([{ screenId: "admin-panel", role: "admin" }]);
  await openLab(page);
  await expect(opensAt(page)).toHaveText(/^Opens at: Admin panel as Admin\s*·\s*Change$/);
  await warmRow(page).getByRole("button", { name: /^(Prepare|Try again): Warm table ready$/ }).click();
  // Starting: the replay takes 8 s in this flow, so the polled checklist shows it.
  await expectWarmState(page, "running", 20_000);
  await expect(warmRow(page).locator(".onb__reason")).toContainText("Admin panel as Admin");
  await evidence(page, testInfo, "warm-running", setupCard(page, "start"));
  await expectWarmState(page, "done", 60_000);
  await expect(warmRow(page).locator(".onb__reason")).toHaveText(/^main checkout as it is · vibeboard-web-\d at Admin panel as Admin$/);
  // Done: only "Warm up" stays, for a warm-up after the warm screens change (U3).
  await expect(warmRow(page).getByRole("button", { name: /Warm table ready$/ })).toHaveText(["Warm up"]);
  await evidence(page, testInfo, "warm-ready", setupCard(page, "start"));
  const held = (await warmStatus()).devices.find((d) => d.state === "ready");
  expect(held?.screenId).toBe("admin-panel");
  expect(held?.role).toBe("admin");
});

test("a held warm session: labelled on Tables, Runs and Settings, never counted as active", async ({ page }, testInfo) => {
  const ready = (await warmStatus()).devices.find((d) => d.state === "ready");
  test.skip(!ready, "needs the session from the previous test");
  const tableName = ready!.tableName!;
  await prepare(page);

  await page.goto("/tables");
  await waitForApp(page);
  const card = page.locator("li.tcard", { hasText: tableName });
  await expect(card.getByText("warm · Admin panel as Admin", { exact: true })).toBeVisible();
  await expect(card).toContainText("Headless browser held at Admin panel as Admin");
  await expect(card).toContainText("Held at the warm screen. The next run of its platform takes it at once.");
  // Free ends the warm-up (asks first); Cancel keeps it.
  await card.getByRole("button", { name: "Free", exact: true }).click();
  const confirmFree = page.getByRole("dialog", { name: `Free ${tableName}?` });
  await expect(confirmFree).toContainText("The warm-up ends.");
  await confirmFree.getByRole("button", { name: "Cancel" }).click();
  await expect(confirmFree).toHaveCount(0);
  // Counted free, not busy.
  await expect(page.getByText(/^0 busy$/)).toBeVisible();
  await evidence(page, testInfo, "held-tables");

  await page.goto(`/p/${lab.slug}/runs`);
  await waitForApp(page);
  const active = page.locator(".runs__active li.arun");
  await expect(active).toHaveCount(1);
  await expect(active).toContainText("Warm-up · Admin panel as Admin");
  await expect(active).toContainText("Held at the screen, headless · any run takes the table at once");
  await expect(active.getByRole("progressbar")).toHaveCount(0);
  // The "Active and queued" count leaves warm sessions out; so do the rail's Runs and the project's Runs link.
  await expect(page.locator(".runs__title").first()).toHaveText("Active and queued");
  await expect(page.getByRole("navigation", { name: "Projects and pages" }).getByRole("link", { name: "Runs", exact: true })).toBeVisible();
  await expect(page.locator(".pnav__foot").getByRole("link", { name: /^Runs$/ })).toBeVisible();
  // Flow health ignores it: the Admin panel flow never ran.
  await expect(page.getByRole("row", { name: /Admin panel/ })).toContainText("Never ran");
  await evidence(page, testInfo, "held-runs");

  await page.goto("/settings");
  await waitForApp(page);
  await expect(page.locator(".ov-list__row", { hasText: tableName })).toContainText("warm · Admin panel as Admin");
  await expect(page.getByText("Nothing running right now.")).toBeVisible();
  await evidence(page, testInfo, "held-settings");

  // The board does not show the warm run as a capture of the Admin panel lane.
  await page.goto(`/p/${lab.slug}`);
  await waitForApp(page);
  await expect(page.locator(".react-flow__node-screen").first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Capturing screens")).toHaveCount(0);
  await expect(page.getByText("Not run yet").first()).toBeVisible();
  await evidence(page, testInfo, "held-board");
});

test("U2: on a Tables card the warm badge's explanation is not squeezed into a narrow column", async ({ page }, testInfo) => {
  const ready = (await warmStatus()).devices.find((d) => d.state === "ready");
  test.skip(!ready, "needs the session from the earlier test");
  await prepare(page);
  await page.goto("/tables");
  await waitForApp(page);
  const holder = page.locator("li.tcard", { hasText: ready!.tableName! }).locator(".tcard__holder .holder");
  await expect(holder).toBeVisible();
  await evidence(page, testInfo, "U2-tables-card", page.locator("li.tcard", { hasText: ready!.tableName! }));
  const text = holder.locator(".muted");
  const lines = await text.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight || "18")));
  // The free card says its line in one; the warm one ("Held at the warm screen. The next run…") at most two.
  expect(lines, "lines of the warm explanation").toBeLessThanOrEqual(2);
});

test("a capture takes a warm table; the ended sessions are titled in Runs; step 5 stays done", async ({ page }, testInfo) => {
  // Two picks on the fixture's two web tables (the held Admin panel session is kept), then a capture needs a table.
  await setPicks([
    { screenId: "admin-panel", role: "admin" },
    { screenId: "home", role: null },
  ]);
  await json(await api.post(`/api/p/${lab.slug}/warm/prepare`));
  await expect.poll(async () => (await warmStatus()).devices.filter((d) => d.state === "ready").length, { timeout: 60_000 }).toBe(2);
  await prepare(page);
  await page.goto("/tables");
  await waitForApp(page);
  await expect(page.getByText("warm · Admin panel as Admin", { exact: true })).toBeVisible();
  await expect(page.getByText("warm · Home", { exact: true })).toBeVisible();
  await expect(page.getByText(/^2 free$/)).toBeVisible();
  await evidence(page, testInfo, "two-held-tables");

  const capture = await json<{ id: string }[] | { id: string }>(await api.post(`/api/p/${lab.slug}/runs`, { data: { flowIds: ["e2e/sign-in.spec.ts"] } }));
  const captureIds = (Array.isArray(capture) ? capture : [capture]).map((r) => r.id);
  await expect.poll(async () => (await warmStatus()).devices.filter((d) => d.state === "ended").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  await expect
    .poll(async () => {
      const runs = await json<{ id: string; status: string }[]>(await api.get(`/api/p/${lab.slug}/runs`));
      return runs.filter((r) => captureIds.includes(r.id)).every((r) => !["queued", "leasing", "preparing", "running"].includes(r.status));
    }, { timeout: 90_000 })
    .toBe(true);

  // End the other session from the Runs page (its cancel button).
  await page.goto(`/p/${lab.slug}/runs`);
  await waitForApp(page);
  const still = page.locator(".runs__active li.arun", { hasText: "Warm-up ·" });
  await expect(still).toHaveCount(1);
  await still.getByRole("button", { name: /^Cancel Warm-up · / }).click();
  await expect(page.getByText("Run cancelled")).toBeVisible();
  await endLabSessions();
  await page.reload();
  await waitForApp(page);
  // The history names each warm session by its screen and role, never by the flow it replays.
  const history = page.locator("table tbody tr", { hasText: "Warm-up ·" });
  await expect(history).toHaveCount(2, { timeout: 15_000 });
  await expect(page.locator("table tbody tr", { hasText: "Warm-up · Admin panel as Admin" })).toHaveCount(1);
  await expect(page.locator("table tbody tr", { hasText: "Warm-up · Home" })).toHaveCount(1);
  await expect(page.locator("table tbody tr", { hasText: /Warm-up ended: a capture needs vibeboard-web-\d\./ })).toHaveCount(1);
  await expect(page.locator(".runs__active li.arun")).toHaveCount(0);
  await evidence(page, testInfo, "ended-runs");

  await openLab(page);
  await expectWarmState(page, "done");
  await expect(warmRow(page).locator(".onb__reason")).toHaveText("Warmed up before · nothing is held now");
  await evidence(page, testInfo, "warmed-before", setupCard(page, "start"));
});

test("U3: once warmed up, Setup still offers a warm-up for the saved screens", async ({ page }, testInfo) => {
  await openLab(page);
  await expectWarmState(page, "done");
  // Change the warm screens: the toast says they take effect on the next warm-up…
  await openDialog(page);
  await chip(page, "Member settings", "Settings", "Admin").click();
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("They take effect on the next warm-up.")).toBeVisible();
  await evidence(page, testInfo, "U3-no-prepare", setupCard(page, "start"));
  // …and step 5, done for good (warmedAt), still offers "Warm up" on its row.
  await expect(warmRow(page).getByRole("button", { name: /Prepare|Warm up|Try again/ }), "a button on step 5 that starts a warm-up").toBeVisible({ timeout: 5_000 });
});
