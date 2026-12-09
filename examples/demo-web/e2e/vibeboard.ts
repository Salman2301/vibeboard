// vibeboard: Playwright screenshots for the board. A screen is an attachment named "vibeboard:<screen>".
//   await shot(page, testInfo, "checkout-coupon");   or   await shot(page, "checkout-coupon");
// Under vibeboard the shot also gets an element map, from the runtime the daemon ships (VIBEBOARD_SHOT_RUNTIME).
import { pathToFileURL } from "node:url";
import { test, type Page, type TestInfo } from "@playwright/test";

export async function shot(page: Page, testInfoOrName: TestInfo | string, maybeName?: string, opts: { fullPage?: boolean } = {}): Promise<void> {
  const testInfo = typeof testInfoOrName === "string" ? test.info() : testInfoOrName;
  const name = typeof testInfoOrName === "string" ? testInfoOrName : maybeName;
  if (!name) throw new Error("shot() needs a screen name");
  const fullPage = opts.fullPage ?? true;
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.evaluate(() => document.fonts.ready);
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
