// Seeds an e2e fixture instance (serve.mjs) with a realistic board, through the daemon's owner API only:
// a copy of examples/demo-web as a temp git repo ("Pulse"), its first captures, a restyle commit the daemon
// recaptures (so the dashboard has 2 versions), pinned comments (one resolved, one with a reply, one from a guest
// waiting for approval), a board note, board items (label, sticky, text, image), annotations (shape, arrow,
// drawing) and a guest link. What is seeded is named in seed-data.json, which the flows read too.
//   import { seed } from "./seed.mjs";  const manifest = await seed({ origin, root, repoRoot, log });
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";

export const SEED = JSON.parse(readFileSync(new URL("./seed-data.json", import.meta.url), "utf8"));

const ACTIVE = new Set(["queued", "leasing", "preparing", "running"]); // ACTIVE_RUN_STATUSES (src/shared/types.ts)
const DAY_MS = 24 * 3600_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A small JSON client for the daemon's owner API (loopback requests are the owner). */
export function client(origin) {
  async function call(method, path, body, { headers = {}, raw = false, timeoutMs = 30_000 } = {}) {
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      if (raw) init.body = body;
      else {
        init.body = JSON.stringify(body);
        init.headers["content-type"] = "application/json";
      }
    }
    const res = await fetch(`${origin}${path}`, init);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
    return data;
  }
  return {
    get: (path, opts) => call("GET", path, undefined, opts),
    post: (path, body, opts) => call("POST", path, body ?? {}, opts),
    patch: (path, body, opts) => call("PATCH", path, body, opts),
  };
}

function git(cwd, args, env = {}) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Commit everything in the temp repo as the seed author, at a fixed time (so the board says "yesterday", "2 days ago"). */
function commit(cwd, message, at) {
  const date = new Date(at).toISOString();
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return git(cwd, ["rev-parse", "HEAD"]);
}

/**
 * The ports the demo app's dev server may take: from 4900-4999, away from the ones the owner's own daemon hands out to
 * the demo (4500-4599) and from the fixture's (4800-4899). A fixture on 4800-4899 starts at its own port + 100 (4851:
 * 4951 first): each fixture's daemon allocates ports from its own home, so two instances seeding at once (vibeboard's
 * two web tables, or a test run beside a capture) would both take the first free port of a shared range.
 */
export function demoPortRange(port) {
  return Number.isInteger(port) && port >= 4800 && port <= 4899 ? [port + 100, 4999] : [4900, 4999];
}

/** examples/demo-web as a fresh git repo: its own identity and no signing, set in that repo only. */
export function createAppRepo({ repoRoot, appDir, startedAt, port = null }) {
  cpSync(join(repoRoot, "examples", "demo-web"), appDir, { recursive: true, filter: (src) => !/[/\\](node_modules|test-results|playwright-report)([/\\]|$)/.test(src) });
  const configPath = join(appDir, "vibeboard.config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.name = SEED.project.name;
  config.services.web.port = { range: demoPortRange(port) };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  git(appDir, ["init", "-q", "-b", "main"]);
  git(appDir, ["config", "user.name", SEED.author.name]);
  git(appDir, ["config", "user.email", SEED.author.email]);
  git(appDir, ["config", "commit.gpgsign", "false"]);
  git(appDir, ["config", "tag.gpgsign", "false"]);
  return commit(appDir, SEED.commits.first, startedAt - 2 * DAY_MS);
}

/** The restyle the second capture shows: accented, bigger stat numbers on the dashboard. */
function restyleDashboard(appDir, startedAt) {
  const css = join(appDir, "src", "styles.css");
  writeFileSync(
    css,
    `${readFileSync(css, "utf8").trimEnd()}\n/* Dashboard: accent the stat cards */\n.card:has(.stat) { border-top: 3px solid #6c8cff; }\n.stat { font-size: 40px; font-weight: 800; letter-spacing: -0.02em; color: #6c8cff; }\n`,
  );
  return commit(appDir, SEED.commits.restyle, startedAt - DAY_MS);
}

/** A 480x160 palette swatch (the image item): Pulse's accent, success, ink and surface colours. */
function paletteImage() {
  const colors = [
    [108, 140, 255],
    [61, 220, 151],
    [26, 26, 46],
    [244, 245, 250],
  ];
  const png = new PNG({ width: 480, height: 160 });
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const [r, g, b] = colors[Math.min(colors.length - 1, Math.floor(x / (png.width / colors.length)))];
      const i = (png.width * y + x) << 2;
      png.data[i] = r;
      png.data[i + 1] = g;
      png.data[i + 2] = b;
      png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

async function waitForRuns(api, runIds, { timeoutMs = 120_000, log }) {
  const deadline = Date.now() + timeoutMs;
  const done = new Map();
  while (done.size < runIds.length) {
    if (Date.now() > deadline) throw new Error(`captures did not finish in ${timeoutMs / 1000} s (runs ${runIds.join(", ")})`);
    for (const id of runIds) {
      if (done.has(id)) continue;
      const run = await api.get(`/api/runs/${encodeURIComponent(id)}`);
      if (!ACTIVE.has(run.status)) {
        done.set(id, run);
        log(`run ${id} (${run.trigger}) ${run.status}${run.error ? `: ${run.error}` : ""}`);
      }
    }
    if (done.size < runIds.length) await sleep(750);
  }
  const failed = [...done.values()].filter((r) => r.status !== "passed");
  if (failed.length) throw new Error(`captures failed: ${failed.map((r) => `${r.id} ${r.status}${r.error ? ` (${r.error})` : ""}`).join("; ")}`);
  return [...done.values()];
}

async function idle(api, slug, { timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runs = await api.get(`/api/p/${slug}/runs?active=1`);
    if (!runs.some((r) => ACTIVE.has(r.status))) return;
    await sleep(500);
  }
  throw new Error(`${slug} still has runs going after ${timeoutMs / 1000} s`);
}

/**
 * Seeds the daemon at `origin` (owner API). `root` is the fixture's temp folder (the app repo goes in root/app), `port`
 * the fixture's port (it picks the demo app's ports). Returns the manifest: project, screens, comment ids, the seeded
 * guest link, timings.
 */
export async function seed({ origin, root, repoRoot, port = null, log = () => {} }) {
  const api = client(origin);
  const startedAt = Date.now();
  const appDir = join(root, "app");
  const slug = SEED.project.slug;

  // 1. The app repo, added as a project the way `vibeboard init` adds one (its config is committed).
  const firstCommit = createAppRepo({ repoRoot, appDir, startedAt, port });
  const project = await api.post("/api/projects", { root: appDir, name: SEED.project.name }, { timeoutMs: 120_000 });
  if (project.slug !== slug) throw new Error(`the project got slug "${project.slug}", expected "${slug}" (is the home fresh?)`);
  log(`project ${project.slug} added (${appDir})`);

  // 2. First captures: every flow.
  const runs = await api.post(`/api/p/${slug}/capture-all`);
  await waitForRuns(api, runs.map((r) => r.id), { log });

  // 3. A commit the daemon recaptures by itself (git.autoRecaptureOnCommit); capture it ourselves if it does not.
  const before = new Set((await api.get(`/api/p/${slug}/runs`)).map((r) => r.id));
  const restyle = restyleDashboard(appDir, startedAt);
  let recapture = [];
  for (let i = 0; i < 40 && recapture.length === 0; i++) {
    await sleep(250);
    recapture = (await api.get(`/api/p/${slug}/runs`)).filter((r) => !before.has(r.id));
  }
  if (recapture.length === 0) {
    log("no recapture on commit: capturing");
    recapture = await api.post(`/api/p/${slug}/capture-all`);
  }
  await waitForRuns(api, recapture.map((r) => r.id), { log });
  await idle(api, slug);

  const board = await api.get(`/api/p/${slug}/board`);
  const screens = board.screens.map((s) => ({ id: s.id, title: s.title, versions: s.versions, shotId: s.current?.id ?? null }));
  for (const id of SEED.screens) if (!screens.some((s) => s.id === id && s.shotId)) throw new Error(`screen "${id}" was not captured`);
  const twice = screens.find((s) => s.id === SEED.twoVersions);
  if (!twice || twice.versions < 2) throw new Error(`screen "${SEED.twoVersions}" has ${twice?.versions ?? 0} version(s) after the restyle, expected 2`);

  // 4. Comments pinned on screenshots (percent of the shot), a reply, a resolved one, and a board note (board px).
  const c = SEED.comments;
  const dashboard = await api.post(`/api/p/${slug}/comments`, {
    screenId: c.dashboard.screenId,
    x: 18,
    y: 29,
    text: c.dashboard.text,
    annotations: [{ kind: "box", points: [[14.5, 21], [85.5, 40]], color: "#e5484d" }],
  });
  await api.post(`/api/p/${slug}/comments/${dashboard.id}/replies`, { text: c.dashboard.reply });
  const home = await api.post(`/api/p/${slug}/comments`, { screenId: c.home.screenId, x: 34, y: 36, text: c.home.text });
  const login = await api.post(`/api/p/${slug}/comments`, { screenId: c.login.screenId, x: 50, y: 56, text: c.login.text });
  await api.post(`/api/p/${slug}/comments/${login.id}/resolve`, { resolved: true, note: c.login.resolvedNote });
  const note = await api.post(`/api/p/${slug}/comments`, { screenId: null, x: 1660, y: 560, text: SEED.note.text });

  // 5. Board items: a label, a sticky, a text block and an image, right of the lanes.
  const items = {};
  items.label = await api.post(`/api/p/${slug}/board-items`, { kind: "label", x: 1660, y: 120, text: SEED.items.label });
  items.sticky = await api.post(`/api/p/${slug}/board-items`, { kind: "sticky", x: 1660, y: 230, text: SEED.items.sticky, color: "yellow" });
  items.text = await api.post(`/api/p/${slug}/board-items`, { kind: "text", x: 1910, y: 230, w: 320, h: 120, text: SEED.items.text, color: "gray" });
  const attachment = await api.post(`/api/p/${slug}/attachments`, paletteImage(), { raw: true, headers: { "content-type": "image/png", "x-filename": SEED.items.image } });
  items.image = await api.post(`/api/p/${slug}/board-items`, { kind: "image", x: 1910, y: 380, w: 320, h: 107, attachmentId: attachment.id });

  // 6. Annotations (Part D): an ellipse round the dashboard's stats, an arrow from the note to Settings, a scribble on Login.
  items.ellipse = await api.post(`/api/p/${slug}/board-items`, { kind: "shape", x: 420, y: 300, w: 430, h: 110, color: "red", data: { stroke: 4, shape: "ellipse", points: [[0, 0], [1, 1]] } });
  items.arrow = await api.post(`/api/p/${slug}/board-items`, { kind: "shape", x: 1575, y: 420, w: 80, h: 150, color: "blue", data: { stroke: 4, shape: "arrow", points: [[1, 1], [0, 0]] } });
  const wave = Array.from({ length: 25 }, (_, i) => [i / 24, 0.5 + 0.4 * Math.sin((i / 24) * Math.PI * 4)]);
  items.drawing = await api.post(`/api/p/${slug}/board-items`, { kind: "drawing", x: 1150, y: 1000, w: 260, h: 40, color: "orange", data: { stroke: 3, points: wave } });

  // 7. A guest link, and the guest's comment waiting for the owner's approval (a request that came through a tunnel).
  const guestLink = await api.post("/api/guests", { name: SEED.guest.name, role: SEED.guest.role, projectIds: [project.id], expiresInDays: SEED.guest.expiresInDays });
  const guestToken = guestLink.url.split("/g/")[1];
  const guestComment = await api.post(
    `/api/p/${slug}/comments`,
    { screenId: c.guest.screenId, x: 70, y: 30, text: c.guest.text },
    { headers: { cookie: `vibeboard_guest=${guestToken}`, "x-forwarded-for": "203.0.113.7" } },
  );
  await idle(api, slug);

  return {
    seededAt: new Date().toISOString(),
    seedSeconds: Math.round((Date.now() - startedAt) / 100) / 10,
    project: { id: project.id, slug, name: project.name, root: appDir },
    commits: { first: firstCommit, restyle },
    screens,
    comments: { dashboard: dashboard.id, home: home.id, login: login.id, note: note.id, guest: guestComment.id },
    items: Object.fromEntries(Object.entries(items).map(([k, v]) => [k, v.id])),
    guest: { id: guestLink.id, name: guestLink.name, token: guestToken, path: `/g/${guestToken}` },
  };
}
