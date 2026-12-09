// vibeboard: Sign-ins and auto-seed
// Setup → Sign-ins with a signed-in role saved: the role's sign-in row and "Auto-seed with AI", whose confirm
// lists the account it would create. Cancelled there (no seed task starts), and the setup is put back after.
// String literals in getBy*/click are the board's step labels (the step before each shot): checks use regexes.
import { expect, test } from "@playwright/test";
import { openSetup } from "./setup-page.ts";
import { ownerApi, PROJECT, shot } from "./vibeboard.ts";

interface SetupRole {
  id: string;
  title: string;
  description: string;
  public: boolean;
  apps: string[];
  home: string | null;
  signIn: string | null;
  accountHint: string | null;
}

const MEMBER: SetupRole = {
  id: "member",
  title: "Member",
  description: "Signs in with email; plans the week on the dashboard and changes settings",
  public: false,
  apps: [],
  home: "/dashboard",
  signIn: "email + password at /login",
  accountHint: "The demo server signs in any email",
};

test("Sign-ins and auto-seed", async ({ page }, testInfo) => {
  const api = await ownerApi();
  const route = `/api/p/${encodeURIComponent(PROJECT)}/setup`;
  const before = (await (await api.get(route)).json()) as { roles: SetupRole[] };
  try {
    // What "Save draft" stores after Roles → Add role: a seed task works from the saved roles.
    const saved = await api.patch(route, { data: { roles: [...before.roles.filter((r) => r.id !== MEMBER.id), MEMBER] } });
    expect(saved.ok(), await saved.text()).toBe(true);

    await openSetup(page, "sign-ins");
    const nav = page.getByRole("navigation", { name: /^Setup sections$/ });
    await expect(nav.getByRole("link", { name: /^Sign-ins/ })).toHaveClass(/is-active/);
    await expect(nav.getByRole("link", { name: /^Sign-ins/ })).toContainText("0/1");
    const card = page.locator("#setup-sign-ins");
    const account = card.getByRole("region", { name: /^Member$/ });
    await expect(account).toContainText("Needs sign-in");
    await expect(account.getByLabel(/^Email or username$/)).toHaveValue("");
    await expect(account.getByLabel(/^Password$/)).toHaveAttribute("placeholder", "Not saved");
    await expect(card.getByRole("button", { name: /^Auto-seed with AI$/ })).toBeEnabled();
    await shot(page, testInfo, "setup-sign-ins");

    await card.getByRole("button", { name: "Auto-seed with AI" }).click();
    const confirm = page.getByRole("dialog", { name: /^Auto-seed sign-ins with AI\?$/ });
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText(`${MEMBER.title} (${MEMBER.id})`);
    await expect(confirm.getByRole("button", { name: /^Start seeding$/ })).toBeEnabled();
    await shot(page, testInfo, "setup-auto-seed");

    await confirm.getByRole("button", { name: /^Cancel$/ }).click();
    await expect(confirm).toHaveCount(0);
    await expect(card.locator(".setup-task__top")).toHaveCount(0);
  } finally {
    await api.patch(route, { data: { roles: before.roles } });
    await api.dispose();
  }
});
