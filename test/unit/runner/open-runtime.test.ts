// The shot runtime's open mode against a real page in Playwright's Chromium (skipped when no browser is
// installed): no map on the way, then at VIBEBOARD_OPEN_AT it holds the test until stop or the page closes.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "@playwright/test";
import { SHOT_RUNTIME } from "../../../src/runner/playwright.ts";

type CaptureMap = (page: Page, testInfo: unknown, name: string, opts?: { fullPage?: boolean }) => Promise<void>;

let browser: Browser | null = null;
let skip: string | false = false;
let captureMap: CaptureMap;
const dir = mkdtempSync(join(tmpdir(), "vibeboard-open-runtime-"));
const saved = { at: process.env.VIBEBOARD_OPEN_AT, dir: process.env.VIBEBOARD_OPEN_DIR };

before(async () => {
  ({ captureMap } = (await import(pathToFileURL(SHOT_RUNTIME).href)) as { captureMap: CaptureMap });
  try {
    browser = await chromium.launch();
  } catch (error) {
    skip = `no Chromium for Playwright here (${(error as Error).message.split("\n")[0]})`;
  }
  process.env.VIBEBOARD_OPEN_AT = "checkout";
  process.env.VIBEBOARD_OPEN_DIR = dir;
});

after(async () => {
  await browser?.close();
  rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of [["VIBEBOARD_OPEN_AT", saved.at], ["VIBEBOARD_OPEN_DIR", saved.dir]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** What the runtime uses of Playwright's TestInfo, recording what it did. */
function fakeTestInfo() {
  const info = {
    timeouts: [] as number[],
    attached: [] as string[],
    outputDir: dir,
    setTimeout: (ms: number) => void info.timeouts.push(ms),
    outputPath: (name: string) => join(dir, name),
    attach: async (name: string) => void info.attached.push(name),
  };
  return info;
}

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function appPage(): Promise<Page> {
  const page = await (await browser!.newContext()).newPage();
  await page.setContent("<main><h1>Checkout</h1><button>Pay</button></main>");
  for (const name of ["ready", "stop", "active"]) rmSync(join(dir, name), { force: true });
  return page;
}

test("open mode: screens on the way get no map; at the screen: no timeout, ready, input noted, stop closes the browser", async (t) => {
  if (skip) return t.skip(skip);
  const page = await appPage();
  const info = fakeTestInfo();
  await captureMap(page, info, "cart");
  assert.deepEqual(info.attached, [], "no element map on the way there");
  assert.equal(existsSync(join(dir, "ready")), false);

  let released = false;
  const held = captureMap(page, info, "checkout").then(() => (released = true));
  await until(() => existsSync(join(dir, "ready")), "ready");
  assert.deepEqual(info.timeouts, [0], "the test may wait as long as the owner tests");
  const marker = JSON.parse(readFileSync(join(dir, "ready"), "utf8"));
  assert.equal(marker.browser, browser!.browserType().executablePath(), "the runner brings this browser's app to the front");
  assert.equal(released, false, "held");

  await page.click("button");
  await until(() => existsSync(join(dir, "active")), "the input to be noted");

  await new Promise((r) => setTimeout(r, 500));
  assert.equal(released, false, "still held without stop");
  writeFileSync(join(dir, "stop"), "done\n");
  await held;
  assert.equal(page.isClosed(), true, "the context is closed so the flow cannot go on past the screen");
  assert.deepEqual(info.attached, [], "the screen to test gets no map either");
});

test("open mode: closing the page lets the test go", async (t) => {
  if (skip) return t.skip(skip);
  const page = await appPage();
  const held = captureMap(page, fakeTestInfo(), "checkout");
  await until(() => existsSync(join(dir, "ready")), "ready");
  await page.close();
  await held;
  assert.equal(existsSync(join(dir, "stop")), false);
});
