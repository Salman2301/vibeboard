// vibeboard: Explore budget
// Setup → Explore budget: how many new screens one Explore may capture (50 picked here), which the Confirm card
// below repeats. Left unsaved: the next flows load the seeded setup again.
// String literals in getBy*/click are the board's step labels (the step before each shot): checks use regexes.
import { expect, test } from "@playwright/test";
import { openSetup, setupCard } from "./setup-page.ts";
import { parkMouse, shot } from "./vibeboard.ts";

test("Explore budget", async ({ page }, testInfo) => {
  await openSetup(page, "budget");
  const nav = page.getByRole("navigation", { name: /^Setup sections$/ });
  await expect(nav.getByRole("link", { name: /^Explore budget$/ })).toHaveClass(/is-active/);

  const card = setupCard(page, "budget");
  const budget = card.getByRole("radiogroup", { name: /^New screens per Explore$/ });
  await expect(budget.getByRole("radio", { name: /^20$/ })).toHaveAttribute("aria-checked", "true");
  await budget.getByRole("radio", { name: "50" }).click();
  await expect(budget.getByRole("radio", { name: /^50$/ })).toHaveAttribute("aria-checked", "true");
  await expect(card.locator(".budget-field__hint")).toHaveText(/^Up to 50 new screens per Explore/);

  const confirm = page.getByRole("region", { name: /^Confirm$/ });
  await expect(confirm.getByText(/^An Explore task captures up to 50 new screens on the main page\.$/)).toBeVisible();
  await expect(confirm.getByRole("button", { name: /^Confirm & start exploring$/ })).toBeEnabled();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await parkMouse(page);
  await shot(page, testInfo, "setup-budget");
});
