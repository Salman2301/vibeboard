// The helper files `vibeboard init` writes into a repo: the Maestro launch subflow every
// mobile flow starts with, and the Playwright helpers (shot(), signIn(), expectAccess()).
// A repo's copy is the owner's code: it is written when missing, and replaced only while it is exactly a text an
// earlier vibeboard generated (an edited one is left alone). SHOT_TS starts with a "vibeboard-helper vN" line;
// when it changes, the text it replaces goes into OLDER_SHOT_TS (src/tasks/helpers-text.ts mirrors SHOT_TS).
import { createHash } from "node:crypto";
import type { VibeBoardConfig } from "../shared/config.ts";

export const LAUNCH_YAML = `# vibeboard launch subflow: opens the dev build on the bundler of the checkout being captured.
# Start every flow with:
#   - runFlow: vibeboard/launch.yaml        (relative to the flow file)
# vibeboard passes VIBEBOARD_APP_ID, VIBEBOARD_DEV_CLIENT_URL and VIBEBOARD_METRO_URL with -e on every run.
# Set VIBEBOARD_READY_TEXT in the app's env (vibeboard.config.json) to text the first screen shows.
appId: \${VIBEBOARD_APP_ID}
name: vibeboard launch
---
- launchApp:
    clearState: true
    stopApp: true
- openLink: \${VIBEBOARD_DEV_CLIENT_URL}
# iOS asks "Open in “App”?" for custom schemes on a fresh simulator.
- tapOn:
    text: "Open"
    optional: true
# A cold bundle can take minutes.
- extendedWaitUntil:
    visible: \${typeof VIBEBOARD_READY_TEXT === "undefined" ? ".+" : VIBEBOARD_READY_TEXT}
    timeout: 180000
- extendedWaitUntil:
    notVisible: ".*(Bundling|Downloading|Loading from).*"
    timeout: 180000
# The dev menu can open over the app on first launch: close it when it shows.
- runFlow:
    when:
      visible: "Go home"
    commands:
      - tapOn:
          text: "Continue"
          optional: true
      - swipe:
          direction: DOWN
`;

export const SHOT_TS = `// vibeboard-helper v3
// vibeboard: Playwright helpers for the board. A screen is an attachment named "vibeboard:<screen>".
//   await shot(page, testInfo, "checkout-coupon");   or   await shot(page, "checkout-coupon");
// Under vibeboard the runtime the daemon ships (VIBEBOARD_SHOT_RUNTIME) takes the shot: from the top of the page,
// dev overlays hidden, an app's scrolling main area unrolled, with an element map; "open a screen to test it"
// stops at the shot there.
// Sign-in and role variants: a flow signs in as one role, and vibeboard can run it as the screen's other roles
// too (their sign-in under this role's env names, VIBEBOARD_ROLE set to the role it runs as).
//   await signIn(page, "member", async (page, { email, password }) => { ...the app's own login steps... });
//   await expectAccess(page, page.getByRole("heading", { name: "Billing" }));   right before the screen's shot
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

type Shoot = (page: Page, testInfo: TestInfo, name: string, opts: { fullPage: boolean }) => Promise<void>;

export async function shot(page: Page, testInfoOrName: TestInfo | string, maybeName?: string, opts: { fullPage?: boolean } = {}): Promise<void> {
  const testInfo = typeof testInfoOrName === "string" ? test.info() : testInfoOrName;
  const name = typeof testInfoOrName === "string" ? testInfoOrName : maybeName;
  if (!name) throw new Error("shot() needs a screen name");
  const fullPage = opts.fullPage ?? true;
  const runtime = await shotRuntime();
  // The whole shot, picture and map from one state of the page.
  if (runtime?.capture) return runtime.capture(page, testInfo, name, { fullPage });
  // An older runtime, or none: the picture here, then the map.
  // Opening a screen to test it (VIBEBOARD_OPEN_AT): the screens on the way there need no picture.
  if (!process.env.VIBEBOARD_OPEN_AT) {
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.evaluate(() => document.fonts.ready);
    const file = testInfo.outputPath(\`vibeboard-\${name}.png\`);
    await page.screenshot({ path: file, fullPage, animations: "disabled", caret: "hide" });
    await testInfo.attach(\`vibeboard:\${name}\`, { path: file, contentType: "image/png" });
  }
  try {
    await runtime?.captureMap?.(page, testInfo, name, { fullPage });
  } catch {
    // The map is extra: a shot without one is still a shot.
  }
}

async function shotRuntime(): Promise<{ capture?: Shoot; captureMap?: Shoot } | null> {
  const runtime = process.env.VIBEBOARD_SHOT_RUNTIME;
  if (!runtime) return null;
  try {
    return await import(pathToFileURL(runtime).href);
  } catch {
    return null;
  }
}

/** A role's sign-in, read from <ROLE>_EMAIL and <ROLE>_PASSWORD ("member" reads MEMBER_EMAIL, MEMBER_PASSWORD). */
export interface Credentials {
  email: string;
  password: string;
}

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
interface SavedSignIn {
  /** The page login landed on. */
  url: string;
  state: StorageState;
}

/**
 * Sign in as \`role\`, the role this flow is written for, with the app's own login steps. Under vibeboard the first
 * flow of a run to sign in as a role runs \`login\` and keeps the signed-in state (VIBEBOARD_AUTH_DIR); the next ones
 * start from it, on the page login landed on, and log in again when the app no longer takes it. Outside vibeboard it
 * always runs \`login\`.
 */
export async function signIn(page: Page, role: string, login: (page: Page, creds: Credentials) => Promise<void>): Promise<void> {
  const prefix = role.toUpperCase().replace(/-/g, "_");
  const email = process.env[\`\${prefix}_EMAIL\`];
  const password = process.env[\`\${prefix}_PASSWORD\`];
  if (!email || !password) throw new Error(\`signIn("\${role}") needs \${prefix}_EMAIL and \${prefix}_PASSWORD (vibeboard passes the sign-in saved for the role)\`);
  // A role variant run signs in as VIBEBOARD_ROLE (its credentials under this role's names): kept under that role.
  const dir = process.env.VIBEBOARD_AUTH_DIR;
  const file = dir ? join(dir, \`\${(process.env.VIBEBOARD_ROLE || role).replace(/[^a-zA-Z0-9_-]/g, "_")}.json\`) : null;
  const saved = file ? await readSignIn(file) : null;
  if (saved && (await restoreSignIn(page, saved))) return;
  // The app no longer takes the kept session (a flow signed out, or it keeps one session per user): log in afresh.
  if (saved) await forgetSignIn(page, saved);
  await login(page, { email, password });
  if (file) await saveSignIn(file, { url: page.url(), state: await page.context().storageState() });
}

async function readSignIn(file: string): Promise<SavedSignIn | null> {
  try {
    const saved = JSON.parse(await readFile(file, "utf8")) as SavedSignIn;
    return typeof saved?.url === "string" && Array.isArray(saved.state?.cookies) ? saved : null;
  } catch {
    return null;
  }
}

async function saveSignIn(file: string, saved: SavedSignIn): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  // Written whole, then renamed: a flow starting at the same moment never reads half of it.
  const tmp = \`\${file}.\${process.pid}.\${Date.now()}.tmp\`;
  await writeFile(tmp, JSON.stringify(saved));
  await rename(tmp, file);
}

/**
 * The kept state on this page's context: its cookies, its localStorage (set before the app's scripts run), then the
 * page login landed on. False when the app sent the page elsewhere (its login page, most often): it did not take
 * the session.
 */
async function restoreSignIn(page: Page, saved: SavedSignIn): Promise<boolean> {
  const context = page.context();
  if (saved.state.cookies.length) await context.addCookies(saved.state.cookies);
  for (const { origin, localStorage: items } of saved.state.origins ?? []) {
    await context.addInitScript(
      (arg: { origin: string; items: { name: string; value: string }[] }) => {
        try {
          // Once per tab: what the app does with these keys afterwards is its own.
          if (location.origin !== arg.origin || sessionStorage.getItem("vibeboard:signed-in")) return;
          for (const { name, value } of arg.items) localStorage.setItem(name, value);
          sessionStorage.setItem("vibeboard:signed-in", "1");
        } catch {
          // A page without storage (about:blank) has nothing to restore.
        }
      },
      { origin, items },
    );
  }
  if (!/^https?:/.test(saved.url)) return true;
  await page.goto(saved.url);
  // An app redirects a session it rejects on the server, or once its scripts have checked it.
  await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
  return new URL(page.url()).pathname === new URL(saved.url).pathname;
}

/** Drop a kept session the app rejected from this page: its cookies, and the localStorage keys it restored here. */
async function forgetSignIn(page: Page, saved: SavedSignIn): Promise<void> {
  await page.context().clearCookies();
  const origin = /^https?:/.test(page.url()) ? new URL(page.url()).origin : null;
  const names = (saved.state.origins ?? []).find((o) => o.origin === origin)?.localStorage.map((i) => i.name) ?? [];
  if (names.length) await page.evaluate((keys: string[]) => keys.forEach((k) => localStorage.removeItem(k)), names).catch(() => {});
}

/**
 * Right before a screen's shot: the role signed in can reach the screen (\`check\` shows, or returns true, within
 * \`timeout\` ms, 10 s by default). When it cannot, the flow fails as "no access", and vibeboard keeps that role's
 * picture of the screen as a "no access" variant instead of reporting a broken flow.
 */
export async function expectAccess(page: Page, check: Locator | string | ((page: Page) => Promise<boolean>), opts: { timeout?: number; testInfo?: TestInfo } = {}): Promise<void> {
  const timeout = opts.timeout ?? 10_000;
  if (await reached(page, check, timeout)) return;
  // A page the server refused or broke (429 rate limit, 500) is not the role lacking access: a plain failure.
  const trouble = await serverTrouble(page);
  if (trouble) throw new Error(\`the server answered \${trouble} instead of the page, so access was not checked\`);
  // The run reads this annotation from the report: a failure here is "no access", one before it a broken flow.
  (opts.testInfo ?? test.info()).annotations.push({ type: "vibeboard-access", description: "none" });
  const what = typeof check === "function" ? "the access check" : String(check);
  const as = process.env.VIBEBOARD_ROLE ? \` signed in as \${process.env.VIBEBOARD_ROLE}\` : "";
  throw new Error(\`no access\${as}: \${what} did not show within \${timeout} ms\`);
}

/** "429 Too Many Requests" or "500 …" when the page's own load (or its text) says the server refused it; else null. */
async function serverTrouble(page: Page): Promise<string | null> {
  const status = await page
    .evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0] as (PerformanceEntry & { responseStatus?: number }) | undefined;
      return nav?.responseStatus ?? 0;
    })
    .catch(() => 0);
  if (status === 429 || status >= 500) return status === 429 ? "429 Too Many Requests" : \`\${status}\`;
  const text = await page.locator("body").innerText({ timeout: 1_000 }).catch(() => "");
  const head = text.slice(0, 400);
  if (/too many requests|rate limit(ed)? exceeded/i.test(head)) return "429 Too Many Requests";
  if (/^\\s*(internal server error|502 bad gateway|503 service unavailable|504 gateway time-?out)\\b/im.test(head)) return head.trim().split("\\n")[0];
  return null;
}

async function reached(page: Page, check: Locator | string | ((page: Page) => Promise<boolean>), timeout: number): Promise<boolean> {
  if (typeof check !== "function") {
    const locator = typeof check === "string" ? page.locator(check) : check;
    return locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
  }
  const end = Date.now() + timeout;
  for (;;) {
    if (await check(page).catch(() => false)) return true;
    if (Date.now() >= end) return false;
    await page.waitForTimeout(Math.min(250, Math.max(0, end - Date.now())));
  }
}
`;

const trimDir = (dir: string): string => dir.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

/**
 * The vibeboard.ts texts earlier versions generated, by helperHash: 0.1.0 (shot() with the map from the runtime),
 * then shot() handing the whole shot to the runtime, then v2 (signIn() and expectAccess()). A repo copy equal to one
 * of them was never edited.
 */
const OLDER_SHOT_TS: readonly string[] = [
  "fe81fa2e581ad1c6c93adee8da77808a1ab99ee07fe49554810446be31f44634",
  "2606f60d7f3b2588e95e9525a7bfde21d89f3679d8ee196bbbbc0d40156798aa",
  "f2e642b1007b95be984c5c055def4f3c0c87f75defb4a48e14bf2e73dc6692d6",
];

/** A helper text's fingerprint: sha256 of it trimmed, with LF line ends (a copy pasted from a prompt still matches). */
export function helperHash(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n").trim()).digest("hex");
}

export interface HelperFile {
  /** Repo-relative path. */
  path: string;
  content: string;
  /** helperHash of the texts earlier versions generated for it: a copy still equal to one of them is replaced. */
  replaces: string[];
}

/** What to do with a helper in a repo: write it (missing), replace it (an unedited older one), or leave it (current, or edited). */
export function helperAction(existing: string | null, file: Pick<HelperFile, "content" | "replaces">): "write" | "replace" | "current" | "edited" {
  if (existing === null) return "write";
  const hash = helperHash(existing);
  if (hash === helperHash(file.content)) return "current";
  return file.replaces.includes(hash) ? "replace" : "edited";
}

/** Where the helpers go for this config: next to each maestro / playwright app's flows. */
export function helperFiles(config: VibeBoardConfig | null): HelperFile[] {
  const apps = Object.values(config?.apps ?? {});
  const maestroDirs = [...new Set(apps.filter((a) => a.runner === "maestro").map((a) => trimDir(a.flowsDir)))];
  const playwrightDirs = [...new Set(apps.filter((a) => a.runner === "playwright").map((a) => trimDir(a.flowsDir)))];
  const join = (dir: string, file: string) => (dir && dir !== "." ? `${dir}/${file}` : file);
  return [
    ...(maestroDirs.length ? maestroDirs : [".maestro"]).map((dir) => ({ path: join(dir, "vibeboard/launch.yaml"), content: LAUNCH_YAML, replaces: [] })),
    ...(playwrightDirs.length ? playwrightDirs : ["e2e"]).map((dir) => ({ path: join(dir, "vibeboard.ts"), content: SHOT_TS, replaces: [...OLDER_SHOT_TS] })),
  ];
}
