// vibeboard: Home and board
import { expect, test } from "@playwright/test";
import { openHome, paintOverSeedValues, SEED, shot, waitForBoard } from "./vibeboard.ts";

test("Home and board", async ({ page }, testInfo) => {
  await openHome(page);
  const card = page.locator("article.home-card", { hasText: SEED.project.name });
  await expect(card).toBeVisible();
  // The card's checkout path is in the fixture folder: it carries the port.
  await paintOverSeedValues(page);
  await shot(page, testInfo, "home");

  await card.getByRole("link", { name: SEED.project.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${SEED.project.slug}(/board)?$`));
  await waitForBoard(page);
  await expect(page.locator(".react-flow__node-screen")).toHaveCount(SEED.screens.length);
  await shot(page, testInfo, "board");
});
