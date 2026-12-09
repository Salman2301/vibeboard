// vibeboard: Files and Git
// The board's side panel for the owner, on the seeded Pulse repo: the Files tab (the file tree, a file, the code
// viewer) and the Git tab (the working tree and a diff, the commit box, stashes, the branch switcher, worktrees,
// submodules, Fetch / Pull / Push against a local origin, and recovering from a pull the working tree blocks). Each test makes the repo state it shows: files written
// into the fixture's temp repo, the daemon's own git API, and plain git for a stash, a remote and a submodule. Before
// and after each test the repo goes back to how the seed left it (clean, main only, no stash, remote, worktree or
// submodule), so the flows after this one see the seeded board.
// String literals in getBy*/click/fill are the board's step labels (the step before each shot): checks use regexes.
// Commit SHAs (the seed's commits are dated relative to it) and fixture paths (they carry the port) are painted over
// before each shot, so the shots are the same every seed.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { apiGet, baseURL, openBoard, ownerApi, paintOverSeedValues, PROJECT, SEED, shot } from "./vibeboard.ts";

// ------------------------------------------------------------------ the seeded repo

interface Repo {
  /** The project's main checkout (the fixture's temp repo). */
  root: string;
  /** The base page's id: the Git and Files tabs of the main board act on it. */
  page: string;
  /** When the project was added (the seed): dates made here are relative to it, like the frozen browser clock. */
  seededAt: number;
}

interface Status {
  branch: string | null;
  files: { path: string; staged: string | null; unstaged: string | null; untracked: boolean }[];
  stashes: number;
}

const repos = new Map<string, Repo>();

/** The seeded project's checkout and base page; refuses anything that is not a temp fixture repo. */
async function seededRepo(): Promise<Repo> {
  const known = repos.get(baseURL());
  if (known) return known;
  const project = await apiGet<{ root: string; createdAt: string }>(`/api/p/${PROJECT}`);
  const pages = await apiGet<{ id: string; kind: string; base?: boolean }[]>(`/api/p/${PROJECT}/pages`);
  const base = pages.find((p) => p.kind === "explore" && p.base);
  if (!base) throw new Error(`${PROJECT} has no base page`);
  // These flows rewrite the repo (branches, remotes, stashes): only ever the fixture's own copy under the temp folder.
  if (!realpathSync(project.root).startsWith(`${realpathSync(tmpdir())}/`)) throw new Error(`${project.root} is not a fixture repo under ${tmpdir()}: the Git flows only run against e2e/fixture/serve.mjs`);
  const repo = { root: project.root, page: base.id, seededAt: Date.parse(project.createdAt) };
  repos.set(baseURL(), repo);
  return repo;
}

/** git in the fixture repo (or one beside it), as the seed author, without hooks or signing. */
function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: SEED.author.name,
      GIT_AUTHOR_EMAIL: SEED.author.email,
      GIT_COMMITTER_NAME: SEED.author.name,
      GIT_COMMITTER_EMAIL: SEED.author.email,
      ...env,
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A commit made with plumbing (commit-tree): no hooks, no index, a fixed date. */
function commitTree(cwd: string, tree: string, parents: string[], message: string, at: number): string {
  const date = new Date(at).toISOString();
  return git(cwd, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

/** Writes a file in the repo (folders made as needed). */
function write(repo: Repo, path: string, content: string): void {
  const file = join(repo.root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

const gitApi = (repo: Repo, path = ""): string => `/api/p/${PROJECT}/pages/${encodeURIComponent(repo.page)}/git${path}`;

async function call<T>(api: APIRequestContext, method: "GET" | "POST" | "PATCH", path: string, data?: unknown): Promise<T> {
  const res = await api.fetch(path, { method, data });
  if (!res.ok()) throw new Error(`${method} ${path} answered ${res.status()}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** One owner API client for a block of calls. */
async function withApi<T>(fn: (api: APIRequestContext) => Promise<T>): Promise<T> {
  const api = await ownerApi();
  try {
    return await fn(api);
  } finally {
    await api.dispose();
  }
}

const status = (repo: Repo): Promise<Status> => withApi((api) => call<Status>(api, "GET", gitApi(repo, "/status")));

// Names of what the flows add, so the reset knows them.
const SUBMODULE = "vendor/pulse-icons";
const originDir = (repo: Repo): string => join(dirname(repo.root), "pulse-origin.git");
const iconsDir = (repo: Repo): string => join(dirname(repo.root), "pulse-icons");

/**
 * The repo as the seed left it: no stash, worktree, submodule, remote or extra branch, a clean working tree, pushing
 * from the board off; then waits until the board has caught up (no screen stale, the checkout clean).
 */
async function resetRepo(repo: Repo): Promise<void> {
  await withApi(async (api) => {
    const st = await call<Status>(api, "GET", gitApi(repo, "/status"));
    if (st.stashes > 0) {
      for (const e of await call<{ sha: string }[]>(api, "GET", gitApi(repo, "/stashes"))) await call(api, "POST", gitApi(repo, `/stashes/${encodeURIComponent(e.sha)}/drop`), { confirm: true });
    }
    for (const w of await call<{ path: string; kind: string }[]>(api, "GET", `/api/p/${PROJECT}/git/worktrees`)) {
      if (w.kind !== "main") await call(api, "POST", `/api/p/${PROJECT}/git/worktrees/remove`, { path: w.path, force: true, confirm: true });
    }
  });
  // The submodule: out of the index, its folder, its git dir and its config.
  git(repo.root, ["rm", "-r", "-q", "--cached", "-f", "--ignore-unmatch", "--", SUBMODULE, ".gitmodules"]);
  try {
    git(repo.root, ["config", "--remove-section", `submodule.${SUBMODULE}`]);
  } catch {
    // No such section: it was never added.
  }
  for (const path of [join(repo.root, "vendor"), join(repo.root, ".gitmodules"), join(repo.root, ".git", "modules"), iconsDir(repo)]) rmSync(path, { recursive: true, force: true });
  if (git(repo.root, ["remote"]).split("\n").includes("origin")) git(repo.root, ["remote", "remove", "origin"]);
  rmSync(originDir(repo), { recursive: true, force: true });
  git(repo.root, ["worktree", "prune"]);
  for (const b of git(repo.root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n")) if (b && b !== "main") git(repo.root, ["branch", "-q", "-D", b]);
  await withApi(async (api) => {
    const st = await call<Status>(api, "GET", gitApi(repo, "/status"));
    const untracked = st.files.filter((f) => f.untracked).map((f) => f.path);
    const tracked = st.files.filter((f) => !f.untracked).map((f) => f.path);
    if (untracked.length) await call(api, "POST", gitApi(repo, "/discard"), { paths: untracked, side: "untracked", confirm: true });
    if (tracked.length) await call(api, "POST", gitApi(repo, "/discard"), { paths: tracked, side: "all", confirm: true });
    await call(api, "PATCH", "/api/settings", { git: { boardPush: false } });
  });
  await expect
    .poll(
      async () => {
        const st = await status(repo);
        const board = await apiGet<{ git: { dirty: boolean } | null; screens: { badges: string[] }[] }>(`/api/p/${PROJECT}/board`);
        return st.files.length === 0 && st.stashes === 0 && !board.git?.dirty && board.screens.every((s) => !s.badges.includes("stale"));
      },
      { message: "the repo and the board are back as seeded", timeout: 30_000 },
    )
    .toBe(true);
}

// ------------------------------------------------------------------ edits the flows show

const README_DEV = "\n## Develop\n\n`node server.mjs --port 4500`, then open http://localhost:4500.\n";
const DASHBOARD_STREAK = (html: string): string =>
  html.replace('<div class="card"><div class="stat">12</div>Day streak</div>', '<div class="card"><div class="stat">12</div>Day streak</div>\n    <div class="card"><div class="stat">86%</div>Weekly goal</div>');
const NOTES = "# Notes\n\n- Weekly goal card on the dashboard\n- Move Settings into the account menu\n";
const SETTINGS_DARK = (html: string): string => html.replace("<span>Theme</span><span>System</span>", "<span>Theme</span><span>Dark</span>");

function readHead(repo: Repo, path: string): string {
  return git(repo.root, ["show", `HEAD:${path}`]);
}

/** README.md edited and staged, src/dashboard.html edited (the app's screens go stale), NOTES.md new. */
async function dirtyTree(repo: Repo): Promise<void> {
  write(repo, "README.md", `${readHead(repo, "README.md")}\n${README_DEV}`);
  write(repo, "src/dashboard.html", `${DASHBOARD_STREAK(readHead(repo, "src/dashboard.html"))}\n`);
  write(repo, "NOTES.md", NOTES);
  await withApi((api) => call(api, "POST", gitApi(repo, "/stage"), { paths: ["README.md"] }));
}

// ------------------------------------------------------------------ the panel

/** The board's side panel (aside). */
const sidebar = (page: Page): Locator => page.getByRole("complementary", { name: "Comments, threads, files and Git" });

/** A section of the Git tab by its title. */
const section = (panel: Locator, title: string): Locator => panel.locator(`section.gtree-sec[aria-label="${title}"]`);

/** Moves the pointer onto the canvas's empty top-left corner: no hover state in the side panel or on a card. */
async function parkPointer(page: Page): Promise<void> {
  await page.mouse.move(8, 160);
}

/** The board with the Git tab open on the main checkout: its head, the working tree and the commit graph drawn. */
async function openGit(page: Page): Promise<Locator> {
  await openBoard(page, PROJECT, { panel: "git" });
  const panel = sidebar(page).locator(".side-panel.gtree");
  await expect(panel.getByRole("button", { name: /^Branch main: switch or create a branch$/ })).toBeVisible();
  await expect(section(panel, "Changes")).toBeVisible();
  await expect(section(panel, "Commits").locator(".gtree-row").first()).toBeVisible();
  await parkPointer(page);
  return panel;
}

/** Opens a closed section of the Git tab (Stashes and Worktrees start closed). */
async function openSection(sec: Locator): Promise<Locator> {
  const toggle = sec.locator(".gtree-sec__toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  return sec;
}

/** Scrolls the side panel's list so `el` is in view, and waits for the scroll to stop. */
async function bringIntoView(page: Page, el: Locator): Promise<void> {
  await el.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const list = document.querySelector<HTMLElement>(".board-sidebar .side-panel__list");
    if (!list) return true;
    const w = window as unknown as { __vbScroll?: number };
    const same = w.__vbScroll === list.scrollTop;
    w.__vbScroll = list.scrollTop;
    return same;
  }, undefined, { polling: 100 });
  await parkPointer(page);
}

// ------------------------------------------------------------------ flows

const COMMIT_MESSAGE = "Dashboard: a weekly goal card\n\nShows how much of the week's plan is done, next to the streak.";
const STASH = "Settings: dark theme by default";
const NEW_BRANCH = "release/0.4";
const NEW_WORKTREE = "fix/settings-menu";

test.beforeEach(async () => {
  await resetRepo(await seededRepo());
});

test.afterEach(async () => {
  await resetRepo(await seededRepo());
});

// The first test's title is the lane's title. This one: the Files tab (the file tree, a file and the code viewer).
test("Files and Git", async ({ page }) => {
  await openBoard(page, PROJECT, { panel: "files" });
  const files = sidebar(page).locator(".side-files");
  // The base page is an explore page: Files opens on Browse, the code at main.
  await expect(files.getByRole("tab", { name: /^Browse$/ })).toHaveAttribute("aria-selected", "true");
  const tree = files.getByRole("list", { name: /^Files$/ });
  await expect(tree.getByRole("button", { name: /^README\.md/ })).toBeVisible();
  const src = tree.getByRole("button", { name: "src", exact: true });
  await src.click();
  await expect(src).toHaveAttribute("aria-expanded", "true");
  await expect(tree.locator(".work-tree__row", { hasText: "dashboard.html" })).toBeVisible();
  await expect(tree.locator(".work-tree__row", { hasText: "styles.css" })).toBeVisible();
  await parkPointer(page);
  await paintOverSeedValues(page);
  await shot(page, "files-tree");

  await tree.getByRole("button", { name: "dashboard.html" }).click();
  const view = files.locator(".work-fileview");
  // The path is wrapped in direction marks (ltr): its title is the plain path.
  await expect(view.locator(".work-fileview__path")).toHaveAttribute("title", "src/dashboard.html");
  await expect(view.locator(".work-fileview__code")).toContainText("Day streak");
  await parkPointer(page);
  await paintOverSeedValues(page);
  await shot(page, "files-file");

  // Open (primary) goes to the code viewer; "Open in <editor>" beside it is the external editor.
  await view.getByRole("button", { name: "Open", exact: true }).click();
  const viewer = page.getByRole("dialog", { name: /^Code of src\/dashboard\.html$/ });
  await expect(viewer).toBeVisible();
  await expect(page).toHaveURL(/[?&]code=src%2Fdashboard\.html/);
  await expect(viewer.locator(".cm-content")).toContainText("Day streak");
  await expect(viewer.getByText(/^main checkout$/)).toBeVisible();
  await expect(viewer.getByRole("button", { name: /^Save$/ })).toBeDisabled();
  await parkPointer(page);
  await paintOverSeedValues(page);
  await shot(page, "files-code-viewer");

  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
});

test("Git tab: the working tree and a diff", async ({ page }) => {
  const repo = await seededRepo();
  await dirtyTree(repo);
  const panel = await openGit(page);
  const changes = panel.getByRole("region", { name: "Changes", exact: true });
  await expect(changes.locator(".gtree-sec__n")).toHaveText("3");
  await expect(changes.locator(".gtree-label--staged")).toContainText("Staged");
  await expect(changes.locator(".gtree-label--unstaged")).toContainText("Unstaged");
  await expect(changes.locator(".gtree-label--untracked")).toContainText("Untracked");
  // src/** is the web app's inputs: a change there makes every screen of the app stale.
  await expect(changes.locator("p.gtree-note")).toHaveText(/^Makes \d+ screens? stale: Dashboard\b/);
  await expect(changes.getByRole("button", { name: /^Stage all$/ })).toBeVisible();
  await expect(changes.getByRole("button", { name: /^Unstage all$/ })).toBeVisible();
  await paintOverSeedValues(page);
  await shot(page, "git-changes");

  const row = changes.locator(".gtree-file--work", { hasText: "dashboard.html" });
  await row.locator(".gtree-file__main").click();
  const diff = row.getByRole("table", { name: "Changes in src/dashboard.html (unstaged)" });
  await expect(diff).toBeVisible();
  await expect(diff).toContainText("Weekly goal");
  await expect(row.getByRole("group", { name: /^Makes stale: \d+ screens$/ })).toContainText("Dashboard");
  await expect(row.getByRole("button", { name: /^Stage the hunk @@/ })).toBeVisible();
  await expect(row.getByRole("button", { name: /^Discard the hunk @@/ })).toBeVisible();
  await parkPointer(page);
  await paintOverSeedValues(page);
  await shot(page, "git-diff");
});

test("Git tab: the commit box", async ({ page }) => {
  const repo = await seededRepo();
  write(repo, "src/dashboard.html", `${DASHBOARD_STREAK(readHead(repo, "src/dashboard.html"))}\n`);
  await withApi((api) => call(api, "POST", gitApi(repo, "/stage"), { paths: ["src/dashboard.html"] }));
  const panel = await openGit(page);
  const box = panel.getByRole("region", { name: "Commit", exact: true });
  const message = box.getByRole("textbox", { name: "Commit message" });
  // The section's own toggle is named "Commit" too: the button is the one in the section's body.
  const commit = box.locator("#gtree-sec-commit").getByRole("button", { name: /^Commit$/ });
  await expect(message).toBeEmpty();
  await expect(commit).toBeDisabled();
  // Suggest: a message for what is staged, from the daemon (the file, the screens it touches, the recent subjects).
  await box.getByRole("button", { name: "Suggest" }).click();
  await expect(message).not.toBeEmpty();
  await expect(commit).toBeEnabled();
  await message.fill(COMMIT_MESSAGE);
  await expect(commit).toBeEnabled();
  await expect(box.getByRole("checkbox", { name: /^Amend$/ })).not.toBeChecked();
  await bringIntoView(page, box);
  await paintOverSeedValues(page);
  await shot(page, "git-commit");
});

test("Git tab: stashes", async ({ page }) => {
  const repo = await seededRepo();
  write(repo, "src/settings.html", `${SETTINGS_DARK(readHead(repo, "src/settings.html"))}\n`);
  // Stashed with plain git at a fixed time (an hour before the frozen browser clock): one made now would read "3 hr.
  // ago" on a fresh instance and less on one vibeboard kept warm for a while.
  const at = new Date(repo.seededAt + (SEED.clockOffsetHours - 1) * 3600_000).toISOString();
  git(repo.root, ["stash", "push", "-q", "-m", STASH], { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  expect((await status(repo)).stashes).toBe(1);
  // Something left to stash next to it: the form is live.
  write(repo, "NOTES.md", NOTES);
  const panel = await openGit(page);
  const stashes = await openSection(panel.getByRole("region", { name: "Stashes", exact: true }));
  const entry = stashes.locator(".gtree-stash__item", { hasText: STASH });
  await expect(entry).toBeVisible();
  await expect(entry.getByText(/^this branch$/)).toBeVisible();
  await expect(entry.getByRole("button", { name: /^Apply “Settings: dark theme by default”/ })).toBeVisible();
  await expect(entry.getByRole("button", { name: /^Pop “Settings: dark theme by default”/ })).toBeVisible();
  await expect(entry.getByRole("button", { name: /^Drop “Settings: dark theme by default”$/ })).toBeVisible();
  // The entry's row (the only button of the entry that expands): its files and the screens they touch.
  await entry.getByRole("button", { expanded: false, name: "Settings: dark theme by default" }).click();
  await expect(entry.locator(".gtree-stash__files")).toContainText("settings.html");
  await expect(entry.getByRole("group", { name: /^Touches: \d+ screens$/ })).toContainText("Settings");
  await expect(stashes.getByRole("textbox", { name: /^Stash message$/ })).toBeEditable();
  await expect(stashes.getByRole("button", { name: /^Stash$/ })).toBeEnabled();
  await bringIntoView(page, stashes);
  await paintOverSeedValues(page);
  await shot(page, "git-stashes");
});

test("Git tab: the branch switcher", async ({ page }) => {
  const repo = await seededRepo();
  await withApi(async (api) => {
    for (const name of ["design/dark-mode", "fix/login-copy"]) await call(api, "POST", gitApi(repo, "/branches"), { name, switch: false });
  });
  const panel = await openGit(page);
  await panel.getByRole("button", { name: "Branch main: switch or create a branch" }).click();
  const picker = page.getByRole("dialog", { name: "Switch branch" });
  await expect(picker).toBeVisible();
  const local = picker.getByRole("region", { name: /^Local$/ });
  await expect(local.locator(".gtree-branch")).toHaveCount(3);
  await expect(local.locator(".gtree-branch.is-current")).toContainText("main");
  await expect(local.getByRole("button", { name: /design\/dark-mode/ })).toBeEnabled();
  await parkPointer(page);
  await paintOverSeedValues(page);
  await shot(page, "git-branches");

  await picker.getByRole("textbox", { name: "Find or create a branch" }).fill(NEW_BRANCH);
  await expect(picker.locator(".gtree-branches__new")).toContainText(`New branch ${NEW_BRANCH} from main`);
  await expect(picker.getByRole("button", { name: /^Create and switch$/ })).toBeEnabled();
  await expect(picker.getByRole("button", { name: /^Create only$/ })).toBeEnabled();
  await paintOverSeedValues(page);
  await shot(page, "git-branch-new");

  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
});

test("Git tab: worktrees", async ({ page }) => {
  await withApi((api) => call(api, "POST", `/api/p/${PROJECT}/git/worktrees`, { branch: "feature/streaks", create: true, openBoard: false }));
  const panel = await openGit(page);
  const worktrees = await openSection(panel.getByRole("region", { name: "Worktrees", exact: true }));
  const items = worktrees.locator(".gtree-wt__item");
  await expect(items).toHaveCount(2);
  await expect(items.filter({ hasText: "main checkout" })).toContainText("this board");
  const mine = items.filter({ hasText: "feature/streaks" });
  await expect(mine).toContainText("app-feature-streaks");
  await expect(mine.getByRole("button", { name: /^Open board$/ })).toBeVisible();
  await expect(mine.getByRole("button", { name: /^Remove$/ })).toBeEnabled();
  await bringIntoView(page, worktrees);
  await paintOverSeedValues(page);
  await shot(page, "git-worktrees");

  await worktrees.getByRole("button", { name: "New worktree" }).click();
  const form = worktrees.locator("form.gtree-wt__new");
  await form.getByRole("textbox", { name: /^Branch name$/ }).fill(NEW_WORKTREE);
  await expect(form.getByRole("textbox", { name: /^Folder$/ })).toHaveAttribute("placeholder", /app-fix-settings-menu$/);
  await expect(form.getByRole("button", { name: /^Add worktree$/ })).toBeEnabled();
  await bringIntoView(page, form);
  await paintOverSeedValues(page);
  await shot(page, "git-worktree-new");
  await form.getByRole("button", { name: /^Cancel$/ }).click();
  await expect(form).toHaveCount(0);
});

test("Git tab: submodules", async ({ page }) => {
  const repo = await seededRepo();
  // A small icons repo beside the app (one commit at a fixed date: the same sha every run), added as a submodule.
  const icons = iconsDir(repo);
  mkdirSync(icons, { recursive: true });
  git(icons, ["init", "-q", "-b", "main"]);
  writeFileSync(join(icons, "README.md"), "# Pulse icons\n\nThe icon set of the Pulse apps.\n");
  writeFileSync(join(icons, "streak.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2c1 4 6 6 6 12a6 6 0 0 1-12 0c0-3 2-5 3-7 1 2 2 3 3 3 0-3-1-5 0-8z"/></svg>\n');
  git(icons, ["add", "-A"]);
  const sha = commitTree(icons, git(icons, ["write-tree"]), [], "Pulse icons 1.0", Date.parse("2026-01-15T12:00:00Z"));
  git(icons, ["update-ref", "refs/heads/main", sha]);
  git(repo.root, ["submodule", "add", "-q", icons, SUBMODULE]);

  const panel = await openGit(page);
  const subs = panel.getByRole("region", { name: "Submodules", exact: true });
  await expect(subs).toBeVisible();
  const item = subs.locator(".gtree-sub__item");
  await expect(item).toHaveCount(1);
  await expect(item).toContainText(SUBMODULE);
  await expect(item).toContainText("recorded commit");
  await expect(item).toContainText(`recorded ${sha.slice(0, 7)}`);
  // The new submodule and .gitmodules are staged in Changes.
  await expect(section(panel, "Changes").locator(".gtree-label--staged")).toContainText("2");
  await bringIntoView(page, subs);
  await paintOverSeedValues(page);
  await shot(page, "git-submodules");
});

test("Git tab: fetch, pull and push", async ({ page }) => {
  const repo = await seededRepo();
  // A local origin one commit behind main (the restyle is not pushed) and one ahead of it (a commit made "there").
  const origin = originDir(repo);
  git(repo.root, ["init", "-q", "--bare", "-b", "main", origin]);
  git(repo.root, ["remote", "add", "origin", origin]);
  git(repo.root, ["push", "-q", "origin", "main~1:refs/heads/main"]);
  const there = commitTree(repo.root, git(repo.root, ["rev-parse", "main~1^{tree}"]), [git(repo.root, ["rev-parse", "main~1"])], "Settings: move into the account menu", repo.seededAt + 3600_000);
  git(repo.root, ["push", "-q", "origin", `${there}:refs/heads/main`]);
  git(repo.root, ["fetch", "-q", "origin"]);
  git(repo.root, ["branch", "-q", "--set-upstream-to=origin/main", "main"]);
  // Push shows only with Settings → Git → Allow pushing from the board (policy "ask": it confirms first).
  await withApi((api) => call(api, "PATCH", "/api/settings", { git: { boardPush: true } }));

  const panel = await openGit(page);
  const head = panel.locator(".side-panel__head");
  await expect(head).toContainText("tracks origin/main");
  await expect(head.getByText(/^↑1 to push$/)).toBeVisible();
  await expect(head.getByText(/^↓1 to pull$/)).toBeVisible();
  const fetchBtn = head.getByRole("button", { name: /^Fetch$/ });
  const pull = head.getByRole("button", { name: /^Pull$/ });
  const push = head.getByRole("button", { name: /^Push$/ });
  await expect(pull).toBeEnabled();
  await expect(push).toBeEnabled();
  // Fetch first (nothing new: origin is local), and the shot once its toast is gone.
  await head.getByRole("button", { name: "Fetch", exact: true }).click();
  const fetched = page.locator(".toast", { hasText: "Fetched from origin" });
  await expect(fetched).toBeVisible();
  await expect(fetchBtn).toBeEnabled();
  await expect(fetched).toHaveCount(0, { timeout: 20_000 });
  await expect(head.getByText(/^↓1 to pull$/)).toBeVisible();
  await parkPointer(page);
  await paintOverSeedValues(page);
  await shot(page, "git-remote");

  await head.getByRole("button", { name: "Push", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Push main?" });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("1 commit goes to origin/main.");
  await parkPointer(page);
  await paintOverSeedValues(page);
  await shot(page, "git-push-confirm");
  await confirm.getByRole("button", { name: /^Cancel$/ }).click();
  await expect(confirm).toHaveCount(0);
  // Nothing was pushed: origin is where it was.
  expect(git(repo.root, ["rev-parse", "origin/main"])).toBe(there);
});

test("Git tab: a pull blocked by local edits is recovered from the panel", async ({ page }) => {
  const repo = await seededRepo();
  const origin = originDir(repo);
  const other = join(dirname(repo.root), "pulse-other");
  git(repo.root, ["init", "-q", "--bare", "-b", "main", origin]);
  git(repo.root, ["remote", "add", "origin", origin]);
  git(repo.root, ["push", "-q", "origin", "main"]);
  git(repo.root, ["branch", "-q", "--set-upstream-to=origin/main", "main"]);
  try {
    // Someone else changes the top of README.md and pushes; this checkout has an edit at the bottom of the same file.
    rmSync(other, { recursive: true, force: true });
    git(dirname(repo.root), ["clone", "-q", origin, other]);
    writeFileSync(join(other, "README.md"), `Pulse, as the team describes it.\n\n${readFileSync(join(other, "README.md"), "utf8")}`);
    git(other, ["commit", "-q", "-am", "README: a first line"]);
    git(other, ["push", "-q", "origin", "main"]);
    git(repo.root, ["fetch", "-q", "origin"]);
    appendFileSync(join(repo.root, "README.md"), "\nLocal note: run the seed first.\n");

    const panel = await openGit(page);
    const head = panel.locator(".side-panel__head");
    await head.getByRole("button", { name: /^Pull$/ }).click();
    const callout = panel.locator(".gtree-recovery");
    await expect(callout).toContainText("Your edits to 1 file would be overwritten.");
    await expect(callout.getByRole("button", { name: /^Fix with AI$/ })).toBeVisible();
    await expect(callout.getByRole("button", { name: /^Discard them…$/ })).toBeVisible();
    await parkPointer(page);
    await paintOverSeedValues(page);
    await shot(page, "git-pull-blocked");

    await callout.getByRole("button", { name: /^Stash, pull and reapply$/ }).click();
    await expect(page.locator(".toast", { hasText: "Pulled origin/main into main" })).toBeVisible();
    await expect(callout).toHaveCount(0);
    // The branch is updated and the edit is back.
    const readme = readFileSync(join(repo.root, "README.md"), "utf8");
    expect(readme).toContain("Pulse, as the team describes it.");
    expect(readme).toContain("Local note: run the seed first.");
    expect((await status(repo)).stashes).toBe(0);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});
