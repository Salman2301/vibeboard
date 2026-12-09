// vibeboard: Settings
import { test } from "@playwright/test";
import { shot } from "./vibeboard";

test("Settings", async ({ page }, testInfo) => {
  await page.goto("/dashboard");
  await shot(page, testInfo, "dashboard");
  await page.getByTestId("settings").click();
  await shot(page, testInfo, "settings");
});
