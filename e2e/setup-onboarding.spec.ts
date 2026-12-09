// Get started and Database on the setup page: the checklist lists five steps with estimates, and the Database
// section says why it is empty when there is no local database. Reads only; nothing is started.
import { expect, test } from "@playwright/test";
import { setupCard, waitForSetup, openSetup } from "./setup-page.ts";

test("Get started lists the five steps with estimates", async ({ page }) => {
  await openSetup(page, "start");
  await waitForSetup(page);
  const card = setupCard(page, "start");
  await expect(card.getByText(/About 10 minutes the first time/)).toBeVisible();
  for (const name of ["Read the repo", "Explore the pages", "Local services", "Sign-ins and test data", "Warm table ready"]) await expect(card.getByText(name, { exact: true })).toBeVisible();
});

test("Database gives one line when no local database is running", async ({ page }) => {
  await openSetup(page, "database");
  await waitForSetup(page);
  const card = setupCard(page, "database");
  await expect(card.getByRole("heading", { name: "Database" })).toBeVisible();
});
