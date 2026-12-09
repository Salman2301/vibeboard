// vibeboard: Sign in
import { test } from "@playwright/test";
import { shot } from "./vibeboard";

test("Sign in", async ({ page }, testInfo) => {
  await page.goto("/");
  await shot(page, testInfo, "home");
  await page.getByTestId("sign-in").click();
  await shot(page, testInfo, "login");
  await page.fill("#email", "ana@example.com");
  await page.fill("#password", "secret");
  await page.getByTestId("submit").click();
  await shot(page, testInfo, "dashboard");
});
