// vibeboard: App pages
// The pages around the boards, on the seeded fixture: Home's project and account menus, every Settings section,
// Runs (with a run's drawer), Inbox, Stations (the devices and their tables) and Add project, the guest-link dialogs (Settings → Sharing, and
// "Share this screen…" on the board), what a guest sees through the seeded link (board, screen menu, their
// comments, owner-only pages, Home) and the locked page a stranger gets.
//
// Nothing here changes what the other flows see: creating a guest link is answered in the browser with a fixed link
// (its token is random and its origin carries the port, and a created link could only be revoked, never removed);
// only the seeded guest link's "last seen" moves once the guest flows opened it. Values that change with every seed,
// port or checkout (the MCP token, ids, SHAs, durations, ports, paths, that "last seen") are painted over before a
// shot, so two runs give the same shots.
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import {
  newRemoteContext,
  openAsGuest,
  openBoard,
  openHome,
  parkMouse,
  prepare,
  screenCard,
  SEED,
  seedManifest,
  shot,
  waitForApp,
  waitForBoard,
} from "./vibeboard.ts";

// ------------------------------------------------------------------ helpers

/** A page of the app opened by URL (the clock frozen first), once it booted. */
async function open(page: Page, path: string): Promise<void> {
  await prepare(page);
  await page.goto(path);
  await waitForApp(page);
}

/** The app's left rail ("Projects and pages"): the activity logo, the projects, Add project, Stations, Runs, Inbox, Settings. */
const rail = (page: Page) => page.getByRole("navigation", { name: "Projects and pages" });

/** Settings' own section list. */
const settingsNav = (page: Page) => page.getByRole("navigation", { name: "Settings sections" });

/** The section on the right of Settings. */
const settingsMain = (page: Page) => page.locator(".set-main");

/** Clicks a Settings section and waits until it is drawn (its heading, no skeleton left). */
async function settingsSection(page: Page, label: string, slug: string): Promise<Locator> {
  await settingsNav(page).getByRole("link", { name: label, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/settings/${slug}$`));
  return sectionReady(page, label);
}

async function sectionReady(page: Page, label: string): Promise<Locator> {
  const main = settingsMain(page);
  await expect(main.getByRole("heading", { level: 2, name: label, exact: true })).toBeVisible();
  await expect(settingsNav(page).getByRole("link", { name: label, exact: true })).toHaveAttribute("aria-current", "page");
  await expect(main.locator(".skeleton")).toHaveCount(0);
  return main;
}

/**
 * Ready for a shot: pointer parked (no hover states or tooltips), every image that shows loaded. An image clipped
 * away by a scrolling or overflow-hidden ancestor (Home's screen strip) does not show, and a lazy one never loads.
 */
async function settle(page: Page): Promise<void> {
  await parkMouse(page);
  await page.waitForFunction(
    () =>
      [...document.images].every((img) => {
        const r = img.getBoundingClientRect();
        let [left, top, right, bottom] = [Math.max(r.left, 0), Math.max(r.top, 0), Math.min(r.right, window.innerWidth), Math.min(r.bottom, window.innerHeight)];
        for (let el = img.parentElement; el && right > left && bottom > top; el = el.parentElement) {
          const style = getComputedStyle(el);
          const c = el.getBoundingClientRect();
          if (style.overflowX !== "visible") [left, right] = [Math.max(left, c.left), Math.min(right, c.right)];
          if (style.overflowY !== "visible") [top, bottom] = [Math.max(top, c.top), Math.min(bottom, c.bottom)];
        }
        const shows = right > left && bottom > top;
        return !shows || (img.complete && img.naturalWidth > 0);
      }),
    undefined,
    { timeout: 20_000 },
  );
  await expect(page.locator('[role="tooltip"]:visible')).toHaveCount(0);
}

/**
 * Values that change with every seed, run, port or checkout. `fill` (when set) is what the bar is as wide as, for
 * values whose length changes too.
 */
const VOLATILE = {
  /** vibeboard's random ids: run_…, cmt_…, sht_… */
  id: { pattern: /\b[a-z]{3}_[0-9a-f]{12}\b/g, fill: "run_0a1b2c3d4e5f" },
  /** Durations: "3s", "1.6s", "(3 s)", "1m 05s". */
  duration: { pattern: /\b\d+(?:\.\d+)? ?(?:ms|s)\b|\b\d+[hm] \d+[ms]\b/g, fill: "0.0 s" },
  /** ISO times in logs. */
  isoTime: { pattern: /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g },
  /** Commit SHAs (their dates are relative to the seed, so they change every seed). */
  sha: { pattern: /\b[0-9a-f]{7,40}\b/g },
  /** Playwright's per-test lines: their worker number and order change run to run. */
  testLine: { pattern: /[✓✘].*/g, fill: "✓  0 e2e/flow.spec.ts:5:5 › Flow (0.0s)" },
  /** The visible start of the MCP token (the rest is dots). */
  tokenStart: { pattern: /^[\w-]+(?=•)/g },
  /** Ports: the instance's own (vibeboard picks it from a range), the demo app's dev server (from its range). */
  port: { pattern: /(?<=vibeboard-e2e-|localhost:|127\.0\.0\.1:)\d{2,5}\b/g, fill: "4800" },
  /** The stdio command's node and checkout paths (each worktree has its own). */
  stdioPaths: { pattern: /^.+(?= mcp$)/g, fill: "/usr/local/bin/node …/vibeboard/bin/vibeboard.mjs" },
  /** The start of a guest link's token (random per seed). */
  guestToken: { pattern: /(?<=\/g\/|^)[\w-]+(?=…|$)/g, fill: "Abc123" },
  /** A guest link's "last seen": "Never" on a fresh instance, a time once a guest flow opened it. */
  lastSeen: { pattern: /^.+$/g, fill: "3 hr. ago" },
} satisfies Record<string, { pattern: RegExp; fill?: string }>;

type Volatile = (typeof VOLATILE)[keyof typeof VOLATILE];

/**
 * Paints over the parts of the text under `scope` that match `what.pattern` (see VOLATILE): each match becomes a
 * neutral bar as wide as the text (or as `what.fill`), so the shot is the same run to run and still shows where the
 * value is. A text node is replaced by one inline wrapper, so grid and flex layouts (the run log's lines) keep their
 * cells; text already painted over is left alone.
 */
async function redact(scope: Locator, what: Volatile): Promise<void> {
  await expect(scope.first()).toBeVisible();
  const page = scope.page();
  await page.addStyleTag({ content: ".e2e-redacted { color: transparent !important; -webkit-text-fill-color: transparent !important; background: rgba(128, 128, 128, 0.3) !important; border-radius: 3px; }" });
  const count = await scope.evaluateAll(
    (roots, { source, flags, fill }) => {
      let n = 0;
      for (const root of roots) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        while (walker.nextNode()) nodes.push(walker.currentNode as Text);
        for (const node of nodes) {
          if (node.parentElement?.closest(".e2e-redacted")) continue;
          const text = node.data;
          const matches = [...text.matchAll(new RegExp(source, flags))].filter((m) => m[0].length > 0);
          if (!matches.length) continue;
          const wrap = document.createElement("span");
          let at = 0;
          for (const m of matches) {
            wrap.append(text.slice(at, m.index));
            const bar = document.createElement("span");
            bar.className = "e2e-redacted";
            bar.textContent = fill ?? m[0];
            wrap.append(bar);
            at = m.index + m[0].length;
          }
          wrap.append(text.slice(at));
          node.replaceWith(wrap);
          n += matches.length;
        }
      }
      return n;
    },
    { source: what.pattern.source, flags: what.pattern.flags, fill: "fill" in what ? what.fill : undefined },
  );
  expect(count, `nothing matched ${what.pattern} to paint over`).toBeGreaterThan(0);
}

/** The guest links table of Settings → Sharing: the seeded link's token start and its "last seen" painted over. */
async function redactGuestLinks(sharing: Locator): Promise<void> {
  const row = sharing.getByRole("row").filter({ hasText: SEED.guest.name });
  await redact(row.locator(".dtable__sub"), VOLATILE.guestToken);
  await redact(row.locator("td").nth(4), VOLATILE.lastSeen);
}

/**
 * Answers the next "create a guest link" in the browser, as the daemon would (POST /api/guests), with a fixed token on
 * the daemon's default address: the instance keeps its guest links as seeded and the link reads the same every run.
 */
async function answerGuestLinkCreation(page: Page): Promise<{ created: () => Record<string, unknown> | null }> {
  const now = await page.evaluate(() => Date.now());
  let created: Record<string, unknown> | null = null;
  await page.route("**/api/guests", async (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const input = route.request().postDataJSON() as { name: string; projectIds: string[]; role: "comment" | "view"; expiresInDays: number | null };
    const token = "Jr4nQaE2ePreviewTokenXk7Lw2Qz9VbT5mHs3dGfYc0";
    created = {
      id: "gst_e2epreview01",
      name: input.name,
      projectIds: input.projectIds,
      role: input.role,
      tokenPreview: token.slice(0, 6),
      url: `http://localhost:4747/g/${token}`,
      createdAt: new Date(now).toISOString(),
      expiresAt: input.expiresInDays === null ? null : new Date(now + input.expiresInDays * 86400_000).toISOString(),
      revokedAt: null,
      lastSeenAt: null,
    };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(created) });
  });
  return { created: () => created };
}

// ------------------------------------------------------------------ Home

// The board names this spec's lane after its first test: "App pages" (the header's title). This one is Home: the
// project's menu, the account menu and the keyboard shortcuts.
test("App pages", async ({ page }, testInfo) => {
  await openHome(page);
  const card = page.locator("article.home-card", { hasText: SEED.project.name });
  await expect(card).toBeVisible();
  await expect(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
  await expect(page.getByRole("img", { name: "2 things", exact: true })).toHaveText("2");
  await expect(card.getByRole("list", { name: `Latest screens of ${SEED.project.name}` }).getByRole("img")).toHaveCount(SEED.screens.length);

  await card.getByRole("button", { name: `${SEED.project.name} actions` }).click();
  const projectMenu = page.getByRole("menu", { name: `${SEED.project.name} actions` });
  await expect(projectMenu.getByRole("menuitem")).toHaveText(["Open board", "Runs and flow health", "Capture every app", "Explore with T3", "Project prompts"]);
  // The seeded checkout is <tmp>/vibeboard-e2e-<port>/app: the port is the instance's.
  await redact(card.locator(".home-card__root"), VOLATILE.port);
  await settle(page);
  await shot(page, testInfo, "home-project-menu");
  await page.keyboard.press("Escape");
  await expect(projectMenu).toBeHidden();

  await page.getByRole("button", { name: "You (owner): account menu" }).click();
  const account = page.getByRole("menu", { name: "You" });
  await expect(account.getByText("Owner · this Mac")).toBeVisible();
  await expect(account.getByRole("menuitem", { name: /Sharing and guests/ })).toBeVisible();
  await expect(account.getByRole("menuitemcheckbox", { name: /Light/ })).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "account-menu");

  await account.getByRole("menuitem", { name: /Keyboard shortcuts/ }).click();
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(shortcuts).toBeVisible();
  await expect(shortcuts.getByRole("heading", { name: "General" })).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "keyboard-shortcuts");
  await page.keyboard.press("Escape");
  await expect(shortcuts).toBeHidden();
});

// ------------------------------------------------------------------ Settings

test("Settings: overview, tables, prompts, runs and models", async ({ page }, testInfo) => {
  await openHome(page);
  await rail(page).getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  const overview = await sectionReady(page, "Overview");
  await expect(overview.getByRole("heading", { name: "T3 connection" })).toBeVisible();
  await expect(overview.getByText("T3 is not connected")).toBeVisible();
  await expect(overview.getByRole("button", { name: "Connect T3" })).toBeVisible();
  await expect(overview.getByText("vibeboard-web-1")).toBeVisible();
  await expect(overview.getByText("Claude Code")).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "settings-overview");

  const tables = await settingsSection(page, "Tables", "tables");
  await expect(tables.getByRole("spinbutton", { name: "Idle minutes" }).first()).toBeVisible();
  await expect(tables.getByText("Most Web tables")).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "settings-tables");

  const prompts = await settingsSection(page, "Prompts", "prompts");
  await expect(prompts.getByRole("heading", { name: /^Comment/ })).toBeVisible();
  await expect(prompts.getByRole("textbox", { name: "Template" })).toHaveValue(/\{\{comment\.text\}\}/);
  // The preview is filled from a seeded comment: wait for its text (it names the project).
  await expect(prompts.getByText(/on the vibeboard board of Pulse/).first()).toBeVisible();
  // Comment and task ids are random per seed: they only show in the preview.
  await redact(prompts.locator(".prompts__preview-body"), VOLATILE.id);
  await settle(page);
  await shot(page, testInfo, "settings-prompts");

  const runs = await settingsSection(page, "Runs", "runs");
  await expect(runs.getByRole("switch", { name: "Capture tries at the end of a turn" })).toBeVisible();
  await expect(runs.getByRole("heading", { name: "Visual diff" })).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "settings-runs");

  const models = await settingsSection(page, "Models", "models");
  await expect(models.getByRole("radiogroup", { name: "Thread mode" }).getByRole("radio", { name: "Own worktree" })).toBeChecked();
  await expect(models.getByText("Every template uses the defaults above.")).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "settings-models");
});

test("Settings: sharing, git, notifications, MCP, appearance and about", async ({ page }, testInfo) => {
  await open(page, "/settings/sharing");
  const sharing = await sectionReady(page, "Sharing");
  await expect(sharing.getByRole("combobox", { name: "Provider" })).toHaveValue("none");
  await expect(sharing.getByRole("button", { name: "Start sharing" })).toBeDisabled();
  const guestRow = sharing.getByRole("row").filter({ hasText: SEED.guest.name });
  await expect(guestRow).toBeVisible();
  await expect(guestRow.getByText("Can comment")).toBeVisible();
  await expect(guestRow.getByRole("button", { name: "Revoke" })).toBeVisible();
  await expect(sharing.getByRole("button", { name: "Set passcode" })).toBeDisabled();
  await redactGuestLinks(sharing);
  await settle(page);
  await shot(page, testInfo, "settings-sharing");

  const git = await settingsSection(page, "Git", "git");
  await expect(git.getByRole("radiogroup", { name: "Apply mode" })).toBeVisible();
  await expect(git.getByRole("switch", { name: "Recapture on commit" })).toBeVisible();
  await expect(git.getByRole("switch", { name: "Allow pushing from the board" })).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "settings-git");

  const notifications = await settingsSection(page, "Notifications", "notifications");
  await expect(notifications.getByRole("switch", { name: "macOS notifications" })).not.toBeChecked();
  await settle(page);
  await shot(page, testInfo, "settings-notifications");

  const mcp = await settingsSection(page, "MCP", "mcp");
  await expect(mcp.getByRole("heading", { name: "Connect by hand" })).toBeVisible();
  for (const client of ["Claude Code", "Codex", "Claude Desktop"]) await expect(mcp.getByText(client, { exact: true })).toBeVisible();
  await expect(mcp.getByRole("button", { name: "Reveal token" })).toBeVisible();
  // The MCP token is made fresh with every instance: its first characters show.
  await redact(mcp.locator(".copy-field code").filter({ hasText: "•" }), VOLATILE.tokenStart);
  // The stdio command names this checkout, the HTTP endpoint the instance's port.
  await redact(mcp.locator(".copy-field code").filter({ hasText: / mcp$/ }), VOLATILE.stdioPaths);
  await redact(mcp.locator(".copy-field code").filter({ hasText: /\/mcp$/ }), VOLATILE.port);
  await settle(page);
  await shot(page, testInfo, "settings-mcp");

  const appearance = await settingsSection(page, "Appearance", "appearance");
  const themes = appearance.getByRole("radiogroup", { name: "Theme" });
  await expect(themes.getByRole("radio")).toHaveCount(3);
  await expect(themes.locator('[aria-checked="true"]')).toHaveCount(1);
  await settle(page);
  await shot(page, testInfo, "settings-appearance");

  const about = await settingsSection(page, "About", "about");
  await expect(about.locator(".about__meta dd").first()).toHaveText(/^\d+\.\d+\.\d+/);
  await expect(about.getByText("1 project", { exact: true })).toBeVisible();
  await expect(about.getByText("not connected")).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "settings-about");
});

// ------------------------------------------------------------------ Runs, inbox, tables, add project

test("Shell: one project switcher, the activity popover and the pages nav toggle", async ({ page }) => {
  await open(page, `/p/${SEED.project.slug}/runs`);
  const bar = page.getByRole("banner");
  // The pages nav is open here, so its header is the only project switcher.
  await expect(page.getByRole("navigation", { name: "Pages" }).getByRole("button", { name: "Switch project" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "Switch project" })).toHaveCount(0);
  await expect(bar.getByRole("button", { name: /Inbox|Runs: none active/ })).toHaveCount(0);
  // The rail's logo opens what is working; with nothing running it says so.
  await rail(page).getByRole("button", { name: /^Activity/ }).click();
  const activity = page.getByRole("dialog", { name: "Activity" });
  await expect(activity).toContainText("Nothing is working");
  await page.keyboard.press("Escape");
  await expect(activity).toHaveCount(0);
});

test("Runs: the history, flow health and a run's drawer", async ({ page }, testInfo) => {
  await openHome(page);
  await rail(page).getByRole("link", { name: "Runs", exact: true }).click();
  await expect(page).toHaveURL(/\/runs$/);
  await expect(page.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible();
  const history = page.getByRole("region", { name: "History" });
  // The seed's two runs: the first capture of every flow, then the restyle commit's recapture.
  const rows = history.getByRole("row", { name: /^Run .*, passed$/ });
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Commit");
  await expect(rows.nth(1)).toContainText("Capture all");
  const health = page.getByRole("region", { name: "Flow health" });
  await expect(health.getByRole("row").filter({ hasText: "e2e/settings.spec.ts" })).toContainText("100%");
  await expect(health.getByRole("row").filter({ hasText: "e2e/sign-in.spec.ts" })).toContainText("100%");
  await expect(page.getByText("Nothing running.")).toBeVisible();
  // Durations are the seed's own run times (a second either way each seed).
  await redact(history.locator("td.num.nowrap"), VOLATILE.duration);
  await settle(page);
  await shot(page, testInfo, "runs");

  await rows.nth(0).click();
  const drawer = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Log" }) });
  await expect(drawer).toBeVisible();
  const log = drawer.getByLabel("Run log");
  await expect(log).toContainText("2 passed, 0 failed");
  await expect(drawer.locator(".run-d__shots img")).toHaveCount(4);
  await expect(drawer.getByRole("button", { name: "Re-run" })).toBeVisible();
  // The run id (subtitle), the commit SHA and the log's times and durations change with every seed.
  await redact(drawer.locator(".sheet__subtitle"), VOLATILE.id);
  await redact(drawer.locator(".run-d__elapsed"), VOLATILE.duration);
  await redact(drawer.locator(".meta__row").filter({ hasText: /^Git/ }).locator("dd"), VOLATILE.sha);
  await redact(drawer.locator(".meta__row").filter({ hasText: /^Checkout/ }).locator("dd"), VOLATILE.port);
  for (const what of [VOLATILE.testLine, VOLATILE.id, VOLATILE.isoTime, VOLATILE.duration, VOLATILE.port]) await redact(log, what);
  await settle(page);
  await shot(page, testInfo, "run-drawer");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
});

test("Inbox, tables and add project", async ({ page }, testInfo) => {
  await openHome(page);
  await rail(page).getByRole("link", { name: /^Inbox/ }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  const inbox = page.locator("main");
  await expect(inbox.getByRole("heading", { level: 2, name: /Inbox/ })).toBeVisible();
  await expect(inbox.getByText("Waiting for approval")).toBeVisible();
  await expect(inbox.getByText("Dashboard changed unexpectedly")).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "inbox");

  await rail(page).getByRole("link", { name: "Stations", exact: true }).click();
  await expect(page).toHaveURL(/\/stations$/);
  await expect(page.getByRole("heading", { level: 3, name: "vibeboard-web-1" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 3, name: "vibeboard-web-2" })).toBeVisible();
  await expect(page.getByText("No run is waiting for a table.")).toBeVisible();
  // The table the seed's runs used points at the demo app's dev server, on a port from the app's range.
  await redact(page.locator(".tcard__url"), VOLATILE.port);
  await settle(page);
  await shot(page, testInfo, "tables");

  await rail(page).getByRole("link", { name: "Add project", exact: true }).click();
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole("heading", { name: "Where is the repository?" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Repository URL or folder" })).toBeFocused();
  await expect(page.getByText("Connect T3 to see its projects here.")).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "add-project");
});

test("Add project: a repository's URL is cloned, with its progress and a way out", async ({ page }, testInfo) => {
  // The daemon's cloning is unit-tested against real git. Here its answer is held back, so nothing is downloaded, and
  // inside the page: a shot waits for the network to be idle.
  await page.addInitScript(() => {
    const fetched = window.fetch;
    let answer = (_: Response): void => {};
    window.fetch = (input, init) => {
      if (input === "/api/projects/clone") return new Promise((resolve) => (answer = resolve));
      if (input !== "/api/projects/clone/cancel") return fetched(input, init);
      answer(Response.json({ error: "Cloning was cancelled.", code: "clone_cancelled" }, { status: 409 }));
      return Promise.resolve(Response.json({ cancelled: true }));
    };
  });
  await page.goto("/new");
  const source = page.getByRole("textbox", { name: "Repository URL or folder" });
  await source.fill("my shop");
  await source.press("Enter");
  await expect(page.getByText("That is not a repository URL. A folder starts with / or ~.")).toBeVisible();

  await source.fill("https://github.com/acme/shop");
  await expect(page.getByText(/^Clones into .+\/shop/)).toBeVisible();
  await page.getByRole("button", { name: "Change" }).click();
  await page.getByRole("textbox", { name: "Clone into" }).fill("~/code");
  await expect(page.getByText("Clones into ~/code/shop")).toBeVisible();
  await page.getByRole("textbox", { name: "Clone into" }).press("Enter");

  const progress = page.getByRole("progressbar", { name: "Cloning github.com/acme/shop" });
  await expect(progress).toBeVisible();
  // As the live stream tells it (web/src/state/live.ts).
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("vb-clone", { detail: { root: "/code/shop", repo: "github.com/acme/shop", stage: "downloading", progress: 0.36, received: 13_000_000 } })));
  await expect(progress).toHaveAttribute("aria-valuenow", "36");
  await expect(page.getByText("13 MB")).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "add-project-clone");

  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(progress).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Clone" })).toBeEnabled();
  await expect(source).toHaveValue("https://github.com/acme/shop");
});

// ------------------------------------------------------------------ guest links

test("Guest links: a new link from Settings → Sharing", async ({ page }, testInfo) => {
  await open(page, "/settings/sharing");
  const sharing = await sectionReady(page, "Sharing");
  await redactGuestLinks(sharing);
  await sharing.getByRole("button", { name: "New guest link" }).click();
  const dialog = page.getByRole("dialog", { name: "New guest link" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Create link" })).toBeDisabled();
  await dialog.getByRole("textbox", { name: "Name" }).fill("Jordan (QA)");
  await expect(dialog.getByRole("checkbox", { name: SEED.project.name })).toBeChecked();
  await dialog.getByRole("radiogroup", { name: "Role" }).getByRole("radio", { name: "View only" }).click();
  await expect(dialog.getByRole("radio", { name: "View only" })).toBeChecked();
  await expect(dialog.getByRole("combobox", { name: "Expires" })).toHaveValue("7");
  await expect(dialog.getByRole("button", { name: "Create link" })).toBeEnabled();
  await settle(page);
  await shot(page, testInfo, "guest-link-new");

  const creation = await answerGuestLinkCreation(page);
  await dialog.getByRole("button", { name: "Create link" }).click();
  const created = page.getByRole("dialog", { name: "Link for Jordan (QA)" });
  await expect(created).toBeVisible();
  expect(creation.created()).toMatchObject({ name: "Jordan (QA)", role: "view", projectIds: [seedManifest()?.project.id ?? expect.any(String)] });
  await expect(created.getByText("Copy it now")).toBeVisible();
  await expect(created.locator(".guest-link__url")).toHaveText(/\/g\/Jr4nQa/);
  await expect(created.getByText(/Jordan \(QA\) can view 1 project until/)).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "guest-link-created");
  await created.getByRole("button", { name: "Done" }).click();
  await expect(created).toBeHidden();
});

test("Guest links: share one screen from the board", async ({ page }, testInfo) => {
  await openBoard(page);
  const card = screenCard(page, "settings");
  await card.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Settings: screen menu" });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: /Share this screen/ }).click();
  const dialog = page.getByRole("dialog", { name: "Share Settings" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("textbox", { name: "Who is it for" }).fill("Sam (product)");
  await expect(dialog.getByRole("radio", { name: "Can comment" })).toBeChecked();
  await expect(dialog.getByRole("button", { name: "Create link" })).toBeEnabled();
  await settle(page);
  await shot(page, testInfo, "share-screen-dialog");

  await answerGuestLinkCreation(page);
  await dialog.getByRole("button", { name: "Create link" }).click();
  const link = page.getByRole("dialog", { name: "Link to Settings" });
  await expect(link).toBeVisible();
  // The link lands on the screen: the daemon follows ?to= to a board the link covers.
  await expect(link.locator(".guest-link__url")).toHaveText(/\/g\/Jr4nQa\w+\?to=%2Fp%2Fpulse%2Fboard%3Fscreen%3Dsettings$/);
  await expect(link.getByText(/Sharing is off, so the link uses this machine's address/)).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "share-screen-link");
  await link.getByRole("button", { name: "Done" }).click();
  await expect(link).toBeHidden();
});

// ------------------------------------------------------------------ what a guest sees

test("Guest: the board through the seeded guest link", async ({ browser }, testInfo) => {
  const { context, page: guest } = await openAsGuest(browser);
  try {
    await expect(guest).toHaveURL(/\/p\/pulse(\/board)?(\?.*)?$/);
    await expect(guest.getByRole("button", { name: `${SEED.guest.name} (guest): account menu` })).toBeVisible();
    await expect(guest.locator(".react-flow__node-screen")).toHaveCount(SEED.screens.length);
    // No code and no git for a guest: the sidebar has only Comments and Threads, and nothing owner-only is in the rail.
    const tabs = guest.getByRole("tablist", { name: "Side panel" }).getByRole("tab");
    await expect(tabs).toHaveCount(2);
    await expect(tabs.nth(0)).toHaveAccessibleName("Comments");
    await expect(tabs.nth(1)).toHaveAccessibleName("Threads");
    await expect(guest.getByRole("tab", { name: /Files|Git|Design/ })).toHaveCount(0);
    await expect(rail(guest).getByRole("link", { name: /Settings|Runs|Stations|Inbox|Add project/ })).toHaveCount(0);
    await expect(guest.getByRole("tablist", { name: "Filter comments" }).getByRole("tab", { name: /To approve/ })).toHaveCount(0);
    await waitForBoard(guest);
    await settle(guest);
    await shot(guest, testInfo, "guest-board");

    // The screen menu a guest gets: links, the image, comment and compare. Nothing about code, paths or sharing.
    await screenCard(guest, "dashboard").click({ button: "right" });
    const menu = guest.getByRole("menu", { name: "Dashboard: screen menu" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /Copy link/ })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /Comment/ })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /Share this screen|Open in|Code|Components|Recapture|Copy route/ })).toHaveCount(0);
    await parkMouse(guest);
    await shot(guest, testInfo, "guest-screen-menu");
    await guest.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    await guest.getByRole("button", { name: `${SEED.guest.name} (guest): account menu` }).click();
    const account = guest.getByRole("menu", { name: SEED.guest.name });
    await expect(account.getByText("Guest · can comment")).toBeVisible();
    await expect(account.getByRole("menuitem", { name: /Your comments/ })).toBeVisible();
    await expect(account.getByRole("menuitem", { name: /Unlock owner mode/ })).toBeVisible();
    await expect(account.getByRole("menuitem", { name: /Settings|Sharing/ })).toHaveCount(0);
    await settle(guest);
    await shot(guest, testInfo, "guest-account-menu");
  } finally {
    await context.close();
  }
});

test("Guest: their comments, an owner-only page and Home", async ({ browser }, testInfo) => {
  const { context, page: guest } = await openAsGuest(browser);
  try {
    await guest.getByRole("button", { name: `${SEED.guest.name} (guest): account menu` }).click();
    await guest.getByRole("menu", { name: SEED.guest.name }).getByRole("menuitem", { name: /Your comments/ }).click();
    await expect(guest).toHaveURL(/\/p\/pulse\/mine$/);
    await expect(guest.getByRole("heading", { level: 2, name: "Your comments" })).toBeVisible();
    await expect(guest.getByText(SEED.comments.guest.text)).toBeVisible();
    await expect(guest.getByText("Pending approval").first()).toBeVisible();
    await expect(guest.locator("main .skeleton")).toHaveCount(0);
    await settle(guest);
    await shot(guest, testInfo, "guest-comments");

    await guest.goto("/settings");
    await waitForApp(guest);
    await expect(guest.getByRole("heading", { level: 1, name: "Owner only" })).toBeVisible();
    await expect(guest.getByText("This page is for the owner")).toBeVisible();
    await expect(guest.getByRole("button", { name: "Unlock owner mode" })).toBeVisible();
    await settle(guest);
    await shot(guest, testInfo, "guest-owner-only");

    await guest.goto("/");
    await waitForApp(guest);
    const card = guest.locator("article.home-card", { hasText: SEED.project.name });
    await expect(card).toBeVisible();
    await expect(guest.getByRole("heading", { name: "Needs you" })).toHaveCount(0);
    await expect(guest.getByRole("button", { name: "Add project" })).toHaveCount(0);
    await expect(card.getByRole("button", { name: `${SEED.project.name} actions` })).toHaveCount(0);
    await settle(guest);
    await shot(guest, testInfo, "guest-home");
  } finally {
    await context.close();
  }
});

test("Locked: a stranger without a guest link", async ({ browser }, testInfo) => {
  const context = await newRemoteContext(browser);
  try {
    const stranger = await context.newPage();
    await prepare(stranger);
    await stranger.goto("/");
    await expect(stranger.getByRole("heading", { name: "This vibeboard is private" })).toBeVisible();
    await expect(stranger.getByText(/Open the guest link you were sent/)).toBeVisible();
    await settle(stranger);
    await shot(stranger, testInfo, "private-locked");

    await stranger.getByRole("button", { name: "Unlock owner mode" }).click();
    const unlock = stranger.getByRole("dialog", { name: "Unlock owner mode" });
    await expect(unlock).toBeVisible();
    await expect(unlock.getByLabel("Passcode")).toBeFocused();
    await expect(unlock.getByRole("button", { name: "Unlock" })).toBeDisabled();
    await settle(stranger);
    await shot(stranger, testInfo, "unlock-owner");
  } finally {
    await context.close();
  }
});
