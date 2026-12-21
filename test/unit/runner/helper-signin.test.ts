// The Playwright helper vibeboard writes (vibeboard.ts): signIn() keeps each role's signed-in state for the run
// (VIBEBOARD_AUTH_DIR, per VIBEBOARD_ROLE), expectAccess() fails as "no access" with the annotation the run reads,
// the prompts quote the same text, and an older generated copy is replaced while an edited one is not. The browser
// tests run in Playwright's Chromium (skipped when none is installed).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { helperAction, helperFiles, helperHash, SHOT_TS } from "../../../src/runner/helpers.ts";
import { SHOT_TS as TASK_SHOT_TS } from "../../../src/tasks/helpers-text.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";

type Login = (page: Page, creds: { email: string; password: string }) => Promise<void>;
interface Helper {
  signIn(page: Page, role: string, login: Login): Promise<void>;
  expectAccess(page: Page, check: unknown, opts?: { timeout?: number; testInfo?: { annotations: { type: string; description?: string }[] } }): Promise<void>;
}

const dir = mkdtempSync(join(tmpdir(), "vibeboard-helper-"));
let browser: Browser | null = null;
let skip: string | false = false;
let server: Server;
let base = "";
let helper: Helper;
/** The one session the server takes on /app (a sign-out or a second login elsewhere drops the one before). */
let liveSession = "";

before(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    skip = `no Chromium for Playwright here (${(error as Error).message.split("\n")[0]})`;
  }
  server = createServer((req, res) => {
    if (req.url === "/app" && !(req.headers.cookie ?? "").split(/;\s*/).includes(`session=${liveSession}`)) {
      res.writeHead(302, { location: "/login" });
      return void res.end();
    }
    if (req.url === "/busy") {
      res.writeHead(429, { "content-type": "text/plain" });
      return void res.end("Too many requests, please try again later.");
    }
    if (req.url === "/broken") {
      res.writeHead(500, { "content-type": "text/html" });
      return void res.end("<h1>Something went wrong</h1>");
    }
    if (req.url === "/oops") {
      res.writeHead(200, { "content-type": "text/html" });
      return void res.end("<pre>Internal Server Error</pre>");
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/billing" ? "<h1>Billing</h1>" : `<p>${req.url}</p>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The helper as a repo has it, importable here (its @playwright/test is this checkout's).
  const repo = mkdtempSync(join(dir, "repo-"));
  symlinkSync(join(process.cwd(), "node_modules"), join(repo, "node_modules"));
  writeFileSync(join(repo, "vibeboard.ts"), SHOT_TS);
  helper = (await import(pathToFileURL(join(repo, "vibeboard.ts")).href)) as Helper;
});

after(async () => {
  await browser?.close();
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Run `body` with these env vars (undefined removes one), then put them back. */
async function withEnv<T>(vars: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (values: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  set(vars);
  try {
    return await body();
  } finally {
    set(saved);
  }
}

test("the prompts quote the helper init writes; it carries its version line", () => {
  assert.equal(SHOT_TS, TASK_SHOT_TS);
  assert.match(SHOT_TS.split("\n")[0], /^\/\/ vibeboard-helper v\d+$/);
  for (const name of ["shot", "signIn", "expectAccess"]) assert.match(SHOT_TS, new RegExp(`export async function ${name}\\(`));
});

test("an older generated helper is replaced, an edited one left alone", () => {
  const config = { version: 1, apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: [] } } } as unknown as VibeBoardConfig;
  const file = helperFiles(config).find((f) => f.path === "e2e/vibeboard.ts");
  assert.ok(file);
  assert.equal(file.replaces.length, 3, "the texts of 0.1.0, of the runtime capture() and of v2");
  assert.ok(!file.replaces.includes(helperHash(SHOT_TS)));
  assert.equal(helperAction(null, file), "write");
  assert.equal(helperAction(SHOT_TS, file), "current");
  assert.equal(helperAction(`${SHOT_TS.trim()}\r\n`, file), "current", "line ends and a trailing newline do not count");
  assert.equal(helperAction(`${SHOT_TS}\nexport const mine = 1;\n`, file), "edited");
  const older = "// an older generated helper\nexport async function shot() {}\n";
  assert.equal(helperAction(older, { content: SHOT_TS, replaces: [helperHash(older)] }), "replace");
});

test("signIn(): the first flow of a role logs in and keeps the state; the next starts signed in where login landed", async (t) => {
  if (skip || !browser) return t.skip(skip || "no browser");
  const auth = join(dir, "auth");
  const logins: string[] = [];
  const login: Login = async (page, { email, password }) => {
    logins.push(`${email}/${password}`);
    await page.goto(`${base}/login`);
    await page.evaluate('document.cookie = "session=s1; path=/"; localStorage.setItem("token", "t1")');
    await page.goto(`${base}/home`);
  };
  const fresh = async () => (await browser!.newContext()).newPage();
  await withEnv({ ADMIN_EMAIL: "a@x.dev", ADMIN_PASSWORD: "pw-admin", VIBEBOARD_AUTH_DIR: auth, VIBEBOARD_ROLE: "admin" }, async () => {
    const first = await fresh();
    await helper.signIn(first, "admin", login);
    assert.deepEqual(logins, ["a@x.dev/pw-admin"]);
    assert.ok(existsSync(join(auth, "admin.json")));
    assert.equal((JSON.parse(readFileSync(join(auth, "admin.json"), "utf8")) as { url: string }).url, `${base}/home`);

    const second = await fresh();
    await helper.signIn(second, "admin", login);
    assert.equal(logins.length, 1, "no second login");
    assert.equal(second.url(), `${base}/home`, "on the page login landed on");
    assert.deepEqual((await second.context().cookies()).map((c) => `${c.name}=${c.value}`), ["session=s1"]);
    assert.equal(await second.evaluate('localStorage.getItem("token")'), "t1");
    await second.evaluate('localStorage.setItem("token", "changed")');
    await second.reload();
    assert.equal(await second.evaluate('localStorage.getItem("token")'), "changed", "restored once per tab, then the app's own");
  });

  // A variant run as member: the same flow (signIn "admin"), member's sign-in under ADMIN_*, kept as member's.
  await withEnv({ ADMIN_EMAIL: "m@x.dev", ADMIN_PASSWORD: "pw-member", VIBEBOARD_AUTH_DIR: auth, VIBEBOARD_ROLE: "member" }, async () => {
    await helper.signIn(await fresh(), "admin", login);
    assert.deepEqual(logins, ["a@x.dev/pw-admin", "m@x.dev/pw-member"]);
    assert.ok(existsSync(join(auth, "member.json")));
  });

  // Outside vibeboard: always the login, nothing kept.
  await withEnv({ ADMIN_EMAIL: "a@x.dev", ADMIN_PASSWORD: "pw-admin", VIBEBOARD_AUTH_DIR: undefined, VIBEBOARD_ROLE: undefined }, async () => {
    await helper.signIn(await fresh(), "admin", login);
    assert.equal(logins.length, 3);
  });
  await withEnv({ ADMIN_EMAIL: undefined, ADMIN_PASSWORD: undefined }, async () => {
    await assert.rejects(helper.signIn(await fresh(), "admin", login), /signIn\("admin"\) needs ADMIN_EMAIL and ADMIN_PASSWORD/);
  });
});

test("signIn(): a kept session the app no longer takes logs in again, and the new session is kept", async (t) => {
  if (skip || !browser) return t.skip(skip || "no browser");
  const auth = join(dir, "auth-dropped");
  const logins: string[] = [];
  const login: Login = async (page) => {
    logins.push(liveSession);
    await page.goto(`${base}/login`);
    await page.evaluate(`document.cookie = "session=${liveSession}; path=/"`);
    await page.goto(`${base}/app`);
  };
  const fresh = async () => (await browser!.newContext()).newPage();
  await withEnv({ MEMBER_EMAIL: "m@x.dev", MEMBER_PASSWORD: "pw-member", VIBEBOARD_AUTH_DIR: auth, VIBEBOARD_ROLE: undefined }, async () => {
    liveSession = "a1";
    await helper.signIn(await fresh(), "member", login);
    const kept = await fresh();
    await helper.signIn(kept, "member", login);
    assert.deepEqual(logins, ["a1"], "the kept session works");
    assert.equal(kept.url(), `${base}/app`);

    // A flow signed out: the server dropped a1. The next flow lands on /login from the kept state, so it logs in.
    liveSession = "a2";
    const after = await fresh();
    await helper.signIn(after, "member", login);
    assert.deepEqual(logins, ["a1", "a2"]);
    assert.equal(after.url(), `${base}/app`);
    assert.deepEqual((await after.context().cookies()).map((c) => `${c.name}=${c.value}`), ["session=a2"], "the rejected cookie is gone");
    const saved = JSON.parse(readFileSync(join(auth, "member.json"), "utf8")) as { state: { cookies: { value: string }[] } };
    assert.deepEqual(saved.state.cookies.map((c) => c.value), ["a2"], "the new session replaces the kept one");
    await helper.signIn(await fresh(), "member", login);
    assert.equal(logins.length, 2, "and the next flow starts from it");
  });
});

test("expectAccess(): passes when the screen shows; else the vibeboard-access annotation and a clear error", async (t) => {
  if (skip || !browser) return t.skip(skip || "no browser");
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${base}/billing`);
  const info = { annotations: [] as { type: string; description?: string }[] };
  await helper.expectAccess(page, page.getByRole("heading", { name: "Billing" }), { testInfo: info });
  await helper.expectAccess(page, "h1", { testInfo: info });
  await helper.expectAccess(page, async (p: Page) => p.url().endsWith("/billing"), { testInfo: info });
  assert.deepEqual(info.annotations, []);

  await withEnv({ VIBEBOARD_ROLE: "member" }, async () => {
    await assert.rejects(helper.expectAccess(page, page.getByRole("heading", { name: "Admin" }), { timeout: 200, testInfo: info }), /no access signed in as member: .*did not show within 200 ms/);
  });
  assert.deepEqual(info.annotations, [{ type: "vibeboard-access", description: "none" }]);
  await assert.rejects(helper.expectAccess(page, async () => false, { timeout: 100, testInfo: info }), /no access.*the access check did not show/);
});

test("expectAccess(): a refused (429) or broken (500) page is a plain failure naming the status, never \"no access\"", async (t) => {
  if (skip || !browser) return t.skip(skip || "no browser");
  const page = await (await browser.newContext()).newPage();
  const info = { annotations: [] as { type: string; description?: string }[] };
  await page.goto(`${base}/busy`);
  await assert.rejects(helper.expectAccess(page, "h1", { timeout: 200, testInfo: info }), (e: Error) => /429 Too Many Requests/.test(e.message) && !/no access/.test(e.message));
  await page.goto(`${base}/broken`);
  await assert.rejects(helper.expectAccess(page, page.getByRole("heading", { name: "Billing" }), { timeout: 200, testInfo: info }), /answered 500/);
  await page.goto(`${base}/oops`);
  await assert.rejects(helper.expectAccess(page, "h2", { timeout: 200, testInfo: info }), /answered Internal Server Error/);
  assert.deepEqual(info.annotations, []);
});
