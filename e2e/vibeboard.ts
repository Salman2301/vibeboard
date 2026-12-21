// vibeboard: Playwright screenshots for the board. A screen is an attachment named "vibeboard:<screen>".
//   await shot(page, testInfo, "checkout-coupon");   or   await shot(page, "checkout-coupon");
// Under vibeboard the shot also gets an element map, from the runtime the daemon ships (VIBEBOARD_SHOT_RUNTIME).
//
// Below shot(): the helpers of vibeboard's own flows, which run against the seeded fixture instance
// (e2e/fixture/serve.mjs; what it seeds is in e2e/fixture/seed-data.json, re-exported here as SEED).
// A browser on this machine is the owner (the daemon trusts loopback requests without forwarding headers), so a
// flow's `page` is signed in as the owner already. Flows stay deterministic through prepare(): the browser clock
// is frozen at a fixed offset from the seed (relative times always read "3 hr. ago"), the canvas has stopped
// moving, images are loaded and the network is idle before a shot.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, request, test, type APIRequestContext, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import SEED_DATA from "./fixture/seed-data.json" with { type: "json" };

export async function shot(page: Page, testInfoOrName: TestInfo | string, maybeName?: string, opts: { fullPage?: boolean } = {}): Promise<void> {
  const testInfo = typeof testInfoOrName === "string" ? test.info() : testInfoOrName;
  const name = typeof testInfoOrName === "string" ? testInfoOrName : maybeName;
  if (!name) throw new Error("shot() needs a screen name");
  const fullPage = opts.fullPage ?? true;
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  await expectReadableText(page);
  const file = testInfo.outputPath(`vibeboard-${name}.png`);
  await page.screenshot({ path: file, fullPage, animations: "disabled", caret: "hide" });
  await testInfo.attach(`vibeboard:${name}`, { path: file, contentType: "image/png" });
  const runtime = process.env.VIBEBOARD_SHOT_RUNTIME;
  if (!runtime) return;
  try {
    const { captureMap } = await import(pathToFileURL(runtime).href);
    await captureMap(page, testInfo, name, { fullPage });
  } catch {
    // The map is extra: a shot without one is still a shot.
  }
}

/**
 * No text on the page is squeezed into a column of single letters (a message beside buttons that leave it no room):
 * fails when a text of 12 characters or more takes a line for every 3 of them. Every shot() checks it.
 */
export async function expectReadableText(page: Page): Promise<void> {
  const squeezed = await page.evaluate(() => {
    const out: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const text = node.data.replace(/\s+/g, " ").trim();
      if (text.length < 12 || !node.parentElement?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      if (getComputedStyle(node.parentElement).writingMode !== "horizontal-tb") continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const lines = new Set([...range.getClientRects()].filter((r) => r.width > 1).map((r) => Math.round(r.top)));
      if (lines.size > 3 && text.length / lines.size <= 3) out.push(`"${text.slice(0, 60)}" on ${lines.size} lines`);
    }
    return out;
  });
  expect(squeezed, "text squeezed into a narrow column").toEqual([]);
}

// ------------------------------------------------------------------ the seeded fixture

/** What e2e/fixture/seed.mjs puts on the fixture instance: the project, screens, comment texts, items, guest. */
export const SEED = SEED_DATA;
/** The seeded project's slug ("pulse"). */
export const PROJECT = SEED.project.slug;
/** Its screens, each captured; SEED.twoVersions ("dashboard") has 2 versions. */
export const SCREENS: readonly string[] = SEED.screens;

/** Headers a tunnel adds: with them the daemon no longer treats the browser as the owner on this machine. */
export const REMOTE_HEADERS: Readonly<Record<string, string>> = { "x-forwarded-for": "203.0.113.24" };

/** The fixture's manifest (written by serve.mjs while it runs): ids of what was seeded and the seeded guest link. */
export interface SeedManifest {
  seededAt: string;
  project: { id: string; slug: string; name: string; root: string };
  commits: { first: string; restyle: string };
  screens: { id: string; title: string; versions: number; shotId: string | null }[];
  comments: { dashboard: string; home: string; login: string; note: string; guest: string };
  items: Record<string, string>;
  guest: { id: string; name: string; token: string; path: string };
  origin: string;
  port: number;
}

/** The base URL the flows run against (vibeboard sets VIBEBOARD_BASE_URL; the config's baseURL otherwise). */
export function baseURL(): string {
  const fromProject = test.info().project.use.baseURL;
  const url = fromProject ?? process.env.VIBEBOARD_BASE_URL;
  if (!url) throw new Error("No baseURL: run the flows with e2e/playwright.config.ts or under vibeboard");
  return url.replace(/\/+$/, "");
}

/** An owner API client on the fixture (a loopback request without forwarding headers is the owner). */
export async function ownerApi(): Promise<APIRequestContext> {
  return request.newContext({ baseURL: baseURL() });
}

/** GET an owner API route as JSON, e.g. await apiGet("/api/p/pulse/board"). */
export async function apiGet<T = unknown>(path: string): Promise<T> {
  const api = await ownerApi();
  try {
    const res = await api.get(path);
    if (!res.ok()) throw new Error(`GET ${path} answered ${res.status()}: ${await res.text()}`);
    return (await res.json()) as T;
  } finally {
    await api.dispose();
  }
}

/** POST to an owner API route, e.g. await apiPost("/api/p/pulse/comments", { screenId: "home", x: 10, y: 10, text: "…" }). */
export async function apiPost<T = unknown>(path: string, body: unknown = {}): Promise<T> {
  const api = await ownerApi();
  try {
    const res = await api.post(path, { data: body });
    if (!res.ok()) throw new Error(`POST ${path} answered ${res.status()}: ${await res.text()}`);
    return (await res.json()) as T;
  } finally {
    await api.dispose();
  }
}

/** The manifest of the instance at baseURL(), or null (an instance this checkout's serve.mjs did not start). */
export function seedManifest(): SeedManifest | null {
  const port = new URL(baseURL()).port;
  try {
    const manifest = JSON.parse(readFileSync(join(tmpdir(), `vibeboard-e2e-${port}.json`), "utf8")) as SeedManifest;
    return manifest.port === Number(port) ? manifest : null;
  } catch {
    return null;
  }
}

const anchors = new Map<string, number>();

/** When the seed ran (the seeded project's creation time): the browser clock is frozen relative to it. */
async function seedAnchor(): Promise<number> {
  const url = baseURL();
  let at = anchors.get(url);
  if (at === undefined) {
    const project = await apiGet<{ createdAt: string }>(`/api/p/${encodeURIComponent(PROJECT)}`);
    at = Date.parse(project.createdAt);
    anchors.set(url, at);
  }
  return at;
}

const prepared = new WeakSet<Page>();

/**
 * Makes a page deterministic before its first navigation: Date is frozen at seed + SEED.clockOffsetHours (every
 * seeded time reads "3 hr. ago", commits "yesterday" and "2 days ago"; timers keep running). Idempotent; the
 * open*() helpers call it.
 */
export async function prepare(page: Page): Promise<void> {
  if (prepared.has(page)) return;
  prepared.add(page);
  await page.clock.setFixedTime((await seedAnchor()) + SEED.clockOffsetHours * 3600_000);
}

/** The app booted: the splash ("Loading vibeboard") is gone. */
export async function waitForApp(page: Page): Promise<void> {
  await expect(page.locator(".splash")).toHaveCount(0, { timeout: 20_000 });
  await page.waitForLoadState("networkidle").catch(() => {});
}

/** The canvas stopped moving (fit-view and fly-to animations): the viewport transform is the same 3 polls running. */
export async function settleCanvas(page: Page): Promise<void> {
  const viewport = page.locator(".react-flow__viewport").first();
  let last = "";
  let same = 0;
  for (let i = 0; i < 50 && same < 3; i++) {
    const now = (await viewport.getAttribute("style").catch(() => null)) ?? "";
    same = now === last ? same + 1 : 0;
    last = now;
    await page.waitForTimeout(100);
  }
}

/** The board is drawn: screen cards are up, the images in view have loaded, the canvas is still, the network idle. Parks the pointer. */
export async function waitForBoard(page: Page): Promise<void> {
  await parkMouse(page);
  await waitForApp(page);
  await page.locator(".react-flow__node-screen").first().waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll<HTMLImageElement>(".react-flow img")].every((img) => {
        const r = img.getBoundingClientRect();
        const inView = r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
        return !inView || (img.complete && img.naturalWidth > 0);
      }),
    undefined,
    { timeout: 20_000 },
  );
  await settleCanvas(page);
  await page.waitForLoadState("networkidle").catch(() => {});
}

const PAINTED_CSS = `
  [data-e2e-painted] { color: transparent !important; -webkit-text-fill-color: transparent !important; background: rgba(128, 128, 128, 0.3) !important; border-radius: 3px; }
  [data-e2e-painted="time"] { display: inline-block; width: 64px; overflow: hidden; white-space: nowrap; vertical-align: bottom; }
  [data-e2e-painted="fixed"] { width: 32px !important; min-width: 32px !important; flex: none !important; overflow: hidden; white-space: nowrap; }`;

/**
 * Paints over every element `target` matches (a neutral bar in place of its text), for values that differ from run to
 * run on the same instance. Marked with an attribute React does not manage, so a re-render keeps it. `kind` "fixed"
 * makes the bar one fixed width, so what follows it does not move with the hidden text's width. Returns how many.
 */
export async function paintOver(target: Locator, kind: "" | "fixed" = ""): Promise<number> {
  await expect(target.first()).toBeVisible();
  await target.page().addStyleTag({ content: PAINTED_CSS });
  return target.evaluateAll((els, k) => {
    for (const el of els) el.setAttribute("data-e2e-painted", k);
    return els.length;
  }, kind);
}

/**
 * Paints over the relative times ("3 hr. ago") of what a flow made itself since `since` (the real Date.now() before it
 * made it): they carry the real time, which drifts away from the frozen clock the longer an instance runs (vibeboard
 * keeps a warm instance between runs). Each becomes a bar of one fixed width; seeded times stay as they are.
 */
export async function paintOverTimesSince(page: Page, since: number): Promise<number> {
  await page.addStyleTag({ content: PAINTED_CSS });
  const n = await page.evaluate((from) => {
    let count = 0;
    for (const el of document.querySelectorAll("time[datetime]")) {
      if (Date.parse(el.getAttribute("datetime") ?? "") < from) continue;
      el.setAttribute("data-e2e-painted", "time");
      count++;
    }
    return count;
  }, since - 1000);
  expect(n, "no time made by the flow to paint over").toBeGreaterThan(0);
  return n;
}

/**
 * Paints over the values that change with every seed or port, wherever they show: commit SHAs (the seed dates its
 * commits relative to itself, so they differ every seed) and paths in the fixture folder (they carry the port and this
 * machine's temp folder). An element whose own text is one of these becomes a neutral bar. Returns how many.
 */
export async function paintOverSeedValues(page: Page): Promise<number> {
  await page.addStyleTag({ content: PAINTED_CSS });
  return page.evaluate(() => {
    const hits = new Set<Element>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      // Paths are wrapped in direction marks (ltr) by the UI.
      const text = node.data.replace(/[‎‏⁦-⁩]/g, "").trim();
      const sha = /^[0-9a-f]{7,40}$/.test(text) && /\d/.test(text);
      const fixturePath = /vibeboard-e2e-\d+/.test(text);
      const el = node.parentElement;
      if ((sha || fixturePath) && el && !el.closest("[data-e2e-painted]")) hits.add(el);
    }
    for (const el of hits) el.setAttribute("data-e2e-painted", "");
    return hits.size;
  });
}

/** Moves the pointer off the canvas and cards (no hover toolbars in a shot). */
export async function parkMouse(page: Page): Promise<void> {
  const size = page.viewportSize() ?? { width: 1440, height: 900 };
  await page.mouse.move(size.width - 2, size.height - 2);
}

function query(params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** Home: the project cards. */
export async function openHome(page: Page): Promise<void> {
  await prepare(page);
  await page.goto("/");
  await waitForApp(page);
  await page.locator("article.home-card").first().waitFor({ state: "visible" });
  await parkMouse(page);
}

/** A project's board (default the seeded one), with board query params (screen, v, panel, ref, devices…). */
export async function openBoard(page: Page, slug: string = PROJECT, params: Record<string, string | number | null | undefined> = {}): Promise<void> {
  await prepare(page);
  await page.goto(`/p/${encodeURIComponent(slug)}/board${query(params)}`);
  await waitForBoard(page);
}

/** The board flown to one screen (?screen=); returns its card. */
export async function openScreen(page: Page, slug: string, screenId: string): Promise<Locator> {
  await openBoard(page, slug, { screen: screenId });
  const card = page.locator(`.react-flow__node-screen[data-id="${screenId}"]`);
  await expect(card).toBeVisible();
  await settleCanvas(page);
  return card;
}

/** The screen card of `screenId` on the open board. */
export function screenCard(page: Page, screenId: string): Locator {
  return page.locator(`.react-flow__node-screen[data-id="${screenId}"]`);
}

// ------------------------------------------------------------------ who is looking

export interface ViewerInfo {
  role: "owner" | "guest";
  name: string;
  guestId: string | null;
  canComment: boolean;
}

/** Who the daemon takes this page's browser context for (GET /api/me with its cookies and headers). */
export async function whoAmI(page: Page): Promise<ViewerInfo> {
  const res = await page.request.get("/api/me");
  return (await res.json()) as ViewerInfo;
}

/** The owner on this machine needs nothing: asserts the page's context is the owner. */
export async function signInAsOwner(page: Page): Promise<void> {
  const me = await whoAmI(page);
  if (me.role !== "owner") throw new Error(`expected the owner, the daemon sees ${me.role} "${me.name}" (a context with REMOTE_HEADERS needs unlockOwner())`);
}

/** Context options of the current project (viewport, locale, clock zone…) for contexts a flow makes itself. */
function projectContextOptions(extraHTTPHeaders: Record<string, string> = {}) {
  const use = test.info().project.use;
  return {
    baseURL: baseURL(),
    viewport: use.viewport,
    deviceScaleFactor: use.deviceScaleFactor,
    isMobile: use.isMobile,
    hasTouch: use.hasTouch,
    locale: use.locale,
    timezoneId: use.timezoneId,
    colorScheme: use.colorScheme,
    reducedMotion: use.reducedMotion,
    extraHTTPHeaders: { ...(use.extraHTTPHeaders ?? {}), ...extraHTTPHeaders },
  };
}

/** A browser context that reaches the daemon "through a tunnel" (REMOTE_HEADERS): locked until a guest link or owner unlock. */
export async function newRemoteContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext(projectContextOptions({ ...REMOTE_HEADERS }));
}

/**
 * Owner mode away from this machine: sets the owner passcode (from this machine), then unlocks it in `context`.
 * Setting the passcode ends every other owner session, so unlock one remote context at a time.
 */
export async function unlockOwner(context: BrowserContext, passcode = "e2e-owner-passcode"): Promise<void> {
  const api = await ownerApi();
  try {
    const set = await api.post("/api/owner/passcode", { data: { passcode } });
    if (!set.ok()) throw new Error(`setting the owner passcode answered ${set.status()}: ${await set.text()}`);
  } finally {
    await api.dispose();
  }
  const res = await context.request.post("/api/owner/unlock", { data: { passcode } });
  if (!res.ok()) throw new Error(`unlocking owner mode answered ${res.status()}: ${await res.text()}`);
}

/** A guest link to the seeded project: the seeded one (manifest), else a new one made with the owner API. */
export async function guestLinkPath(name: string = SEED.guest.name): Promise<string> {
  const manifest = seedManifest();
  if (manifest && name === SEED.guest.name) return manifest.guest.path;
  const project = await apiGet<{ id: string }>(`/api/p/${encodeURIComponent(PROJECT)}`);
  const link = await apiPost<{ url: string }>("/api/guests", { name, role: SEED.guest.role, projectIds: [project.id], expiresInDays: SEED.guest.expiresInDays });
  return new URL(link.url).pathname;
}

/** A guest's browser: a remote context that opened the guest link (it lands on the project's board). */
export async function openAsGuest(browser: Browser, opts: { linkPath?: string } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newRemoteContext(browser);
  const page = await context.newPage();
  await prepare(page);
  await page.goto(opts.linkPath ?? (await guestLinkPath()));
  await waitForBoard(page);
  return { context, page };
}
