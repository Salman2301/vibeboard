// Helpers of the setup-page flows (setup*.spec.ts): open /p/:slug/setup[/:section] and bring one section to the
// top of the page, so a shot shows the same part of the page every run.
import { expect, type Locator, type Page } from "@playwright/test";
import { PROJECT, parkMouse, prepare, waitForApp } from "./vibeboard.ts";

export type SetupSectionId = "start" | "initialize" | "environments" | "roles" | "sign-ins" | "local-env" | "database" | "budget";

/** The setup page's card of a section (#setup-<id>). */
export function setupCard(page: Page, id: SetupSectionId): Locator {
  return page.locator(`#setup-${id}`);
}

/** The setup page's scroller (the page body) stopped moving: the same scrollTop 3 polls running. */
export async function settleScroll(page: Page): Promise<void> {
  const body = page.locator("main#main");
  let last = -1;
  let same = 0;
  for (let i = 0; i < 50 && same < 3; i++) {
    const now = await body.evaluate((el) => el.scrollTop).catch(() => 0);
    same = now === last ? same + 1 : 0;
    last = now;
    await page.waitForTimeout(80);
  }
}

/** The setup page has loaded: the form, the local environment's status (Docker's, whatever it is here) and the sign-ins. */
export async function waitForSetup(page: Page): Promise<void> {
  await waitForApp(page);
  await expect(page.getByRole("heading", { level: 2, name: /^Set up / })).toBeVisible({ timeout: 20_000 });
  // The Docker check can take a while; the card shows its body (a Docker badge or what to install) once it answers.
  await expect(setupCard(page, "local-env").locator(".localenv__body")).toBeVisible({ timeout: 45_000 });
  await expect(setupCard(page, "local-env").getByRole("button", { name: "Check again" })).not.toHaveAttribute("aria-busy", "true");
  await expect(setupCard(page, "sign-ins").locator(".skeleton-text")).toHaveCount(0);
  await page.waitForLoadState("networkidle").catch(() => {});
}

/** Scrolls a section's card to the top of the page at once (no smooth scroll mid-shot). */
export async function showSection(page: Page, id: SetupSectionId): Promise<Locator> {
  const card = setupCard(page, id);
  await expect(card).toBeVisible();
  await settleScroll(page);
  await card.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
  await settleScroll(page);
  await parkMouse(page);
  return card;
}

/** /p/:slug/setup or one of its sections, loaded, with that section at the top. */
export async function openSetup(page: Page, section: SetupSectionId | null = null, slug: string = PROJECT): Promise<void> {
  await prepare(page);
  await page.goto(`/p/${encodeURIComponent(slug)}/setup${section ? `/${section}` : ""}`);
  await waitForSetup(page);
  if (section) await showSection(page, section);
  else await parkMouse(page);
}
