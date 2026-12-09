// vibeboard: Project setup
// The setup page's sections, opened from its section nav: Initialize at the top, then Environments and Roles,
// and a new signed-in role typed into the Roles form (left unsaved: the next flows see the seeded setup).
// String literals in getBy*/click are the board's step labels (the step before each shot): checks use regexes.
import { expect, test } from "@playwright/test";
import { openSetup, setupCard, showSection } from "./setup-page.ts";
import { SEED, shot } from "./vibeboard.ts";

const MEMBER = {
  title: "Member",
  id: "member",
  home: "/dashboard",
  who: "Signs in with email; plans the week on the dashboard and changes settings",
  signIn: "email + password at /login",
  hint: "The demo server signs in any email",
};

test("Project setup", async ({ page }, testInfo) => {
  await openSetup(page);
  const sections = page.getByRole("navigation", { name: /^Setup sections$/ });
  await expect(sections.getByRole("link", { name: /^Initialize$/ })).toHaveClass(/is-active/);
  await expect(setupCard(page, "initialize").getByRole("button", { name: /^Initialize with T3$/ })).toBeVisible();
  await shot(page, testInfo, "setup");

  await sections.getByRole("link", { name: "Environments" }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${SEED.project.slug}/setup/environments$`));
  await expect(sections.getByRole("link", { name: /^Environments$/ })).toHaveClass(/is-active/);
  const envs = await showSection(page, "environments");
  await expect(envs.locator(".setup-item")).toHaveCount(1);
  await expect(envs.locator(".setup-item").first()).toContainText("Base");
  await shot(page, testInfo, "setup-environments");

  await sections.getByRole("link", { name: "Roles" }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${SEED.project.slug}/setup/roles$`));
  await expect(sections.getByRole("link", { name: /^Roles$/ })).toHaveClass(/is-active/);
  const roles = await showSection(page, "roles");
  await expect(roles.locator(".setup-item")).toHaveCount(1);
  await expect(roles.locator(".setup-item").first()).toContainText("Public");
  await shot(page, testInfo, "setup-roles");

  // A signed-in role, typed in: its id follows the name, and Sign-ins gets a row for it.
  await roles.getByRole("button", { name: "Add role" }).click();
  const role = roles.locator(".setup-item").nth(1);
  await expect(role.locator(".setup-item__title")).toHaveText(/^New role$/);
  await role.getByLabel(/^Name$/).fill(MEMBER.title);
  await expect(role.getByLabel(/^Role id$/)).toHaveValue(MEMBER.id);
  await role.getByLabel(/^Home route$/).fill(MEMBER.home);
  await role.getByLabel(/^Who it is$/).fill(MEMBER.who);
  await role.getByLabel(/^How to sign in$/).fill(MEMBER.signIn);
  await role.getByLabel(/^Where test accounts come from$/).fill(MEMBER.hint);
  await expect(role.locator(".setup-item__title")).toHaveText(MEMBER.title);
  await expect(role.getByText(/^Signed in$/)).toBeVisible();
  await expect(sections.getByRole("link", { name: /^Sign-ins/ })).toContainText("0/1");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await role.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await shot(page, testInfo, "setup-role-added");
});
