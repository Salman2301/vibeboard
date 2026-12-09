// vibeboard: Comments
// The board's comments, on the seeded Pulse board: pins on a screen, a thread opened from its pin, the Comments tab
// of the side panel (filters and search), writing and posting a plain comment (no T3 needed) and the Resolved
// filter. One flow per test(); each one starts from the seed (the posted comment is deleted again afterwards).
// String literals in getBy*/click are the board's step labels (the step before each shot): checks use regexes.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiGet, openBoard, openScreen, ownerApi, paintOver, paintOverTimesSince, parkMouse, PROJECT, screenCard, SEED, settleCanvas, shot, waitForBoard } from "./vibeboard.ts";

interface ApiComment {
  id: string;
  number: number;
  text: string;
}

/** The side panel (comments, threads, files, git). */
const sidebar = (page: Page): Locator => page.getByRole("complementary", { name: /^Comments, threads, files and Git$/ });

/** A pin on a screen card, by its comment number (its label reads "Comment #1, Open: The stat numbers…"). */
const pin = (card: Locator, n: number): Locator => card.getByRole("button", { name: new RegExp(`^Comment #${n},`) });

/** A filter chip of the Comments tab ("Open 4", "Resolved 1"…). */
const filterChip = (page: Page, label: string): Locator => sidebar(page).getByRole("tablist", { name: /^Filter comments$/ }).getByRole("tab", { name: new RegExp(`^${label}\\s*\\d+$`) });

/** Text typed by the flows (constants, so they are not step labels). */
const SEARCH = "375px";
const NEW_COMMENT = "Make Get started bigger: it is the one thing to do on this page.";

/** Images inside the side panel (group thumbnails, a thread's marks) have loaded. */
async function sidebarImages(page: Page): Promise<void> {
  await page.waitForFunction(
    () => [...document.querySelectorAll<HTMLImageElement>("aside.board-sidebar img")].every((img) => img.complete && img.naturalWidth > 0),
    undefined,
    { timeout: 20_000 },
  );
}

// The first test's title is the lane's title. This one: the pins on a screen.
test("Comments", async ({ page }, testInfo) => {
  const card = await openScreen(page, PROJECT, SEED.comments.dashboard.screenId);
  // #1 is pinned on the dashboard with a red box round the stat cards; its pin says what it is about.
  const first = pin(card, 1);
  await expect(first).toBeVisible();
  await expect(first).toHaveAccessibleName(new RegExp(`^Comment #1, Open: ${SEED.comments.dashboard.text.slice(0, 30)}`));
  await expect(card.locator(".annotations")).toHaveCount(1);
  await parkMouse(page);
  await shot(page, testInfo, "comment-pins");
});

test("Comment thread", async ({ page }, testInfo) => {
  const card = await openScreen(page, PROJECT, SEED.comments.dashboard.screenId);
  await card.getByRole("button", { name: "Comment #1" }).click();
  await expect(page).toHaveURL(/[?&]comment=1(&|$)/);

  // The thread opens in the side panel, in place of the list: the text, its mark, the owner's reply, a reply box.
  const panel = sidebar(page);
  const thread = panel.locator(".thread");
  await expect(thread).toBeVisible();
  await expect(thread.getByRole("button", { name: /^All comments$/ })).toBeVisible();
  await expect(thread.locator(".thread__num")).toHaveText("#1");
  await expect(thread.getByRole("button", { name: /^Dashboard$/ })).toBeVisible();
  await expect(thread.getByText(SEED.comments.dashboard.text)).toBeVisible();
  await expect(thread.getByRole("button", { name: /^1 mark on the screenshot/ })).toBeVisible();
  await expect(thread.getByRole("list", { name: /^Replies$/ }).getByText(SEED.comments.dashboard.reply)).toBeVisible();
  await expect(thread.getByRole("combobox", { name: /^Reply$/ })).toBeVisible();
  await expect(thread.getByRole("button", { name: /^Resolve$/ })).toBeVisible();
  await expect(pin(card, 1)).toHaveClass(/is-selected/);

  await sidebarImages(page);
  await settleCanvas(page);
  await parkMouse(page);
  await shot(page, testInfo, "comment-thread");
});

test("Comments sidebar", async ({ page }, testInfo) => {
  // Start on the Threads tab, then switch to Comments.
  await openBoard(page, PROJECT, { panel: "tasks" });
  const panel = sidebar(page);
  const tabs = panel.getByRole("tablist", { name: /^Side panel$/ });
  await expect(tabs.getByRole("tab", { name: /^Threads/ })).toHaveAttribute("aria-selected", "true");
  await tabs.getByRole("tab", { name: "Comments" }).click();
  await expect(tabs.getByRole("tab", { name: /^Comments/ })).toHaveAttribute("aria-selected", "true");
  await expect(page).not.toHaveURL(/[?&]panel=/);

  // Open comments, grouped by screen in board order, board notes last; the counts on the filter chips.
  await expect(panel.locator(".side-panel__title")).toHaveText("Comments");
  await expect(panel.locator(".side-panel__sub")).toHaveText("4 open · 0 with T3 · 0 to review");
  await expect(filterChip(page, "Open")).toHaveAttribute("aria-selected", "true");
  await expect(filterChip(page, "Open")).toHaveText(/4$/);
  await expect(filterChip(page, "Resolved")).toHaveText(/1$/);
  await expect(filterChip(page, "To approve")).toHaveText(/1$/);
  const groups = panel.locator("section.c-group");
  await expect(groups).toHaveCount(4);
  // Board order: the Settings lane, then the Sign in lane (Home → Login → Dashboard).
  await expect(groups.locator(".c-group__title")).toHaveText(["Settings", "Home", "Dashboard", "Board notes"]);
  await expect(panel.locator(".c-item")).toHaveCount(4);
  await expect(panel.getByRole("button", { name: new RegExp(`^#5 ${SEED.guest.name.replace(/[()]/g, "\\$&")}`) })).toContainText("Waiting for approval");

  await sidebarImages(page);
  await parkMouse(page);
  await shot(page, testInfo, "comments-sidebar");

  // Search matches replies too: "375px" is only in the owner's reply on #1.
  await panel.getByRole("textbox", { name: "Search comments" }).fill(SEARCH);
  await expect(panel.locator(".c-item")).toHaveCount(1);
  await expect(panel.locator(".c-item")).toContainText(SEED.comments.dashboard.text);
  await expect(groups.locator(".c-group__title")).toHaveText(["Dashboard"]);
  await sidebarImages(page);
  await parkMouse(page);
  await shot(page, testInfo, "comments-search");
});

test("New comment", async ({ page }, testInfo) => {
  try {
    const card = await openScreen(page, PROJECT, "home");
    await settleCanvas(page);

    // Comment mode: the board's mode switch (C). The Comments tab shows the tool row, Select element first.
    const mode = page.getByRole("radiogroup", { name: /^Board mode$/ });
    await mode.getByRole("radio", { name: "Comment" }).click();
    await expect(mode.getByRole("radio", { name: /^Comment$/ })).toHaveAttribute("aria-checked", "true");
    await expect(card.locator(".shot-frame__viewport")).toHaveClass(/is-crosshair/);
    const tools = sidebar(page).getByRole("toolbar", { name: /^Comment tools$/ });
    await expect(tools.getByRole("button", { name: /^Select an element$/ })).toHaveAttribute("aria-pressed", "true");

    // The hero's "Get started" link (192, 254, 130 x 48 of the 1280 x 800 shot).
    const img = (await card.locator("img.shot-frame__img").boundingBox())!;
    const at = { x: img.x + img.width * (257 / 1280), y: img.y + img.height * (278 / 800) };
    // Hover until the element map is in (the outline shows): the click then picks that element.
    await expect(async () => {
      await page.mouse.move(at.x + 1, at.y);
      await page.mouse.move(at.x, at.y);
      await expect(card.locator(".el-outline--hover")).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await page.mouse.click(at.x, at.y);

    // The composer is the Comments tab, pinned to the picked element; the draft pin shows on the shot.
    const composer = sidebar(page).locator(".composer");
    await expect(composer).toBeVisible();
    await expect(page.locator(".float-panel")).toHaveCount(0);
    await expect(composer.locator(".composer__title")).toHaveText(/^New comment · Home/);
    const crumbs = composer.getByRole("list", { name: /^The element the comment is about$/ });
    await expect(crumbs).toContainText("Get started");
    await expect(card.getByRole("button", { name: /^New comment$/ })).toBeVisible();
    const input = composer.getByRole("combobox", { name: /^Comment$/ });
    await expect(input).toBeFocused();
    await input.fill(NEW_COMMENT);

    // [ moves the target to the parent element, ] down to its first child; the link is picked again by clicking it.
    await input.blur();
    const current = crumbs.locator(".is-current");
    await page.keyboard.press("[");
    await expect(current).not.toContainText("Get started");
    const parent = (await current.textContent()) ?? "";
    await page.keyboard.press("]");
    await expect(current).not.toHaveText(parent);
    await page.mouse.click(at.x, at.y);
    await expect(current).toContainText("Get started");

    // A box drawn on the shot (the tool row).
    await composer.getByRole("button", { name: /^Box/ }).click();
    const surface = card.locator(".annotate-surface");
    await expect(surface).toBeVisible();
    const s = (await surface.boundingBox())!;
    // Round the link, in % of the shot (the surface covers the whole shot here).
    await page.mouse.move(s.x + s.width * 0.13, s.y + s.height * 0.295);
    await page.mouse.down();
    await page.mouse.move(s.x + s.width * 0.2, s.y + s.height * 0.35, { steps: 4 });
    await page.mouse.move(s.x + s.width * 0.27, s.y + s.height * 0.405, { steps: 4 });
    await page.mouse.up();
    await expect(composer.getByRole("button", { name: /^Undo the last mark$/ })).toBeEnabled();
    await expect(card.locator(".shot-frame__page .annotations")).toHaveCount(1);

    // Without T3 the main action is a plain comment (saved on the board).
    await expect(composer.locator(".split-button__main")).toHaveText("Comment");
    await parkMouse(page);
    await shot(page, testInfo, "comment-composer");

    const postedAt = Date.now();
    await composer.getByRole("button", { name: "Comment", exact: true }).click();
    const toast = page.getByRole("status").filter({ hasText: /^Comment #\d+ added$/ });
    await expect(toast).toBeVisible();
    await toast.getByRole("button", { name: /^Dismiss$/ }).click();
    await expect(toast).toHaveCount(0);
    await expect(composer).toHaveCount(0);
    await expect(mode.getByRole("radio", { name: /^Move$/ })).toHaveAttribute("aria-checked", "true");

    // The new pin is on the card; its thread opens in the side panel.
    const posted = card.getByRole("button", { name: new RegExp(`^Comment #\\d+, Open: ${NEW_COMMENT.slice(0, 20)}`) });
    await expect(posted).toBeVisible();
    await posted.click();
    const thread = sidebar(page).locator(".thread");
    await expect(thread.getByText(NEW_COMMENT)).toBeVisible();
    await expect(thread.locator(".el-target")).toContainText("Pinned to");
    await expect(thread.getByRole("button", { name: /^1 mark on the screenshot/ })).toBeVisible();
    await expect(sidebar(page).getByRole("tab", { name: /^Comments/ })).toContainText("5");
    await sidebarImages(page);
    await waitForBoard(page);
    // Its number counts every comment the instance has had (deleted ones too: #6 on a fresh one, #7 on the next run
    // of a warm one) and its time is the real one: both painted over.
    await paintOver(posted.locator(".pin__n"));
    await paintOver(thread.locator(".thread__num"), "fixed");
    await paintOverTimesSince(page, postedAt);
    await shot(page, testInfo, "comment-posted");
  } finally {
    // Leave the board as seeded for the flows after this one.
    const mine = (await apiGet<ApiComment[]>(`/api/p/${PROJECT}/comments`)).filter((c) => c.text === NEW_COMMENT);
    const api = await ownerApi();
    try {
      for (const c of mine) expect((await api.delete(`/api/p/${PROJECT}/comments/${encodeURIComponent(c.id)}`)).ok()).toBe(true);
    } finally {
      await api.dispose();
    }
  }
});

test("Resolved comments", async ({ page }, testInfo) => {
  await openBoard(page);
  const panel = sidebar(page);
  await panel.getByRole("tablist", { name: /^Filter comments$/ }).getByRole("tab", { name: "Resolved" }).click();
  await expect(filterChip(page, "Resolved")).toHaveAttribute("aria-selected", "true");

  // Only the resolved comment is listed, and the board shows resolved pins instead of the open ones.
  const items = panel.locator(".c-item");
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText("#3");
  await expect(items.first()).toContainText(SEED.comments.login.text);
  await expect(items.first()).toContainText("Resolved");
  await expect(panel.locator(".c-group__title")).toHaveText(["Login"]);
  const login = screenCard(page, SEED.comments.login.screenId);
  await expect(pin(login, 3)).toHaveAccessibleName(/^Comment #3, Resolved:/);
  await expect(pin(screenCard(page, SEED.comments.dashboard.screenId), 1)).toHaveCount(0);
  await sidebarImages(page);
  await parkMouse(page);
  await shot(page, testInfo, "comments-resolved");

  // Its thread: who resolved it, the note left with it, and Reopen in place of Resolve.
  await panel.getByRole("button", { name: "#3" }).click();
  await expect(page).toHaveURL(/[?&]comment=3(&|$)/);
  const thread = panel.locator(".thread");
  await expect(thread.locator(".thread__num")).toHaveText("#3");
  await expect(thread.locator(".thread__resolved")).toContainText("Resolved by Owner");
  await expect(thread.getByText(SEED.comments.login.resolvedNote)).toBeVisible();
  await expect(thread.getByRole("button", { name: /^Reopen$/ })).toBeVisible();
  await expect(pin(login, 3)).toHaveClass(/is-selected/);
  await sidebarImages(page);
  await waitForBoard(page);
  await shot(page, testInfo, "comment-resolved-thread");
});
