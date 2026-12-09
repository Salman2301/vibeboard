// vibeboard: Design tab
// The board sidebar's Design tab: the app's design system as vibeboard found it (Pulse's colour tokens in
// src/styles.css, with how many screens use each), then a token's value opened in the code viewer.
// String literals in getBy*/click are the board's step labels (the step before each shot): checks use regexes.
import { expect, test } from "@playwright/test";
import { openBoard, parkMouse, settleCanvas, shot } from "./vibeboard.ts";

test("Design tab", async ({ page }, testInfo) => {
  await openBoard(page);
  const sidebar = page.getByRole("complementary", { name: /^Comments, threads, files and Git$/ });
  await sidebar.getByRole("tab", { name: "Design" }).click();
  await expect(page).toHaveURL(/[?&]panel=design\b/);
  await expect(sidebar.getByRole("tab", { name: /^Design/ })).toHaveAttribute("aria-selected", "true");

  const design = sidebar.locator(".side-design");
  await expect(design.locator(".side-panel__title")).toHaveText("Design system");
  await expect(design.locator(".side-panel__sub")).toHaveText(/^Detected · \d+ tokens? · \d+ components?$/, { timeout: 20_000 });
  await expect(design.getByRole("heading", { name: /^Colours/ })).toBeVisible();
  const brand = design.locator(".design__token", { hasText: "--brand" });
  await expect(brand).toBeVisible();
  await expect(brand.getByRole("button", { name: /^\d+ screens?$/ })).toBeVisible();
  await expect(design.getByRole("button", { name: /^src\/styles\.css$/ })).toBeVisible();
  await expect(design.getByRole("button", { name: /^Refresh$/ })).not.toHaveAttribute("aria-busy", "true");
  await settleCanvas(page);
  await parkMouse(page);
  await shot(page, testInfo, "board-design");

  // A token's value (--brand's) opens its file at the line that declares it.
  await brand.getByRole("button", { name: "#2f6fed" }).click();
  const code = page.getByRole("dialog", { name: /^Code of src\/styles\.css$/ });
  await expect(code).toBeVisible();
  await expect(page).toHaveURL(/[?&]code=src(%2F|\/)styles\.css/);
  await expect(code.locator(".cv__editor .cm-content")).toContainText("--brand", { timeout: 20_000 });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await parkMouse(page);
  await shot(page, testInfo, "board-design-source");

  await code.getByRole("button", { name: /^Close \(Esc\)$/ }).click();
  await expect(code).toHaveCount(0);
  await expect(design).toBeVisible();
});
