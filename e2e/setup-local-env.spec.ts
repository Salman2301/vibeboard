// vibeboard: Local environment
// Setup → Local environment: Docker's state on this machine (a version badge when it runs, what to install or
// start otherwise), what the repo has for a local stack, and the Start / Stop / Seed and "Set up with AI"
// actions. Nothing is started: the shot is of whatever Docker state this machine has.
import { expect, test } from "@playwright/test";
import { openSetup } from "./setup-page.ts";
import { shot } from "./vibeboard.ts";

test("Local environment", async ({ page }, testInfo) => {
  await openSetup(page, "local-env");
  const nav = page.getByRole("navigation", { name: /^Setup sections$/ });
  await expect(nav.getByRole("link", { name: /^Local environment$/ })).toHaveClass(/is-active/);

  const card = page.locator("#setup-local-env");
  await expect(card.getByRole("heading", { name: /^Local environment$/ })).toBeVisible();
  // Docker: running (its badge) or not (a warning with how to install or start it). Either is a valid shot.
  await expect(card.locator(".localenv__docker").or(card.locator(".localenv__body > .callout--warning"))).toBeVisible();
  await expect(card.locator(".localenv__stack-head")).toContainText("What the repo has");
  await expect(card.getByRole("button", { name: /^Start$/ })).toBeVisible();
  await expect(card.getByRole("button", { name: /^Set up with AI$/ })).toBeEnabled();
  await expect(card.getByRole("switch", { name: /^Use the local environment for captures$/ })).toBeVisible();
  await shot(page, testInfo, "setup-local-env");
});
