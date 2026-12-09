// vibeboard: Board
// The project board of the seeded "Pulse" project, one state per screen: the whole board fitted, a lane and its
// actions menu, a screen card under the pointer, two refs compared, the board's and a screen card's right-click
// menus, the board items and annotations, Annotate mode (D), and the slim top bar. None of these flows change the board.
// The device filter is not covered: it shows only when an app captures more than one device, and Pulse's web
// app captures desktop only.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { openBoard, parkMouse, prepare, PROJECT, screenCard, SEED, settleCanvas, shot, waitForApp, waitForBoard } from "./vibeboard.ts";

/** The seeded lanes (flows) by their titles. */
const SETTINGS_LANE = "Settings";
const SIGN_IN_LANE = "Sign in";

function lane(page: Page, title: string): Locator {
  return page.locator(".react-flow__node-lane").filter({ has: page.getByRole("heading", { name: title, exact: true, level: 3 }) });
}

type Box = { x: number; y: number; width: number; height: number };

/** The part of the canvas a shot can use: the board canvas minus the floating Ask bar and zoom controls at its foot. */
async function canvasArea(page: Page): Promise<Box> {
  const box = await page.locator(".react-flow").first().boundingBox();
  if (!box) throw new Error("the board canvas is not on screen");
  return { x: box.x, y: box.y, width: box.width, height: box.height - 72 };
}

async function unionOf(targets: Locator[]): Promise<Box> {
  const boxes: Box[] = [];
  for (const t of targets) {
    const b = await t.boundingBox();
    if (!b) throw new Error(`not on screen: ${t}`);
    boxes.push(b);
  }
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
}

/** Pans the board (wheel pans it, as a trackpad does) until the targets are centred in the canvas. */
async function centre(page: Page, targets: Locator[]): Promise<void> {
  const area = await canvasArea(page);
  for (let i = 0; i < 4; i++) {
    const u = await unionOf(targets);
    const dx = area.x + area.width / 2 - (u.x + u.width / 2);
    const dy = area.y + area.height / 2 - (u.y + u.height / 2);
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
    // The board pans by half the wheel's delta, the other way round.
    await page.mouse.wheel(-dx * 2, -dy * 2);
    await settleCanvas(page);
  }
}

/** Brings the targets into view as large as they fit: centred, then zoomed in step by step with the zoom controls. */
async function frame(page: Page, targets: Locator[], margin = 40): Promise<void> {
  const zoomIn = page.getByRole("button", { name: "Zoom in" });
  await centre(page, targets);
  for (let i = 0; i < 12; i++) {
    const area = await canvasArea(page);
    const u = await unionOf(targets);
    if (u.width * 1.2 > area.width - 2 * margin || u.height * 1.2 > area.height - 2 * margin) break;
    await zoomIn.click();
    await settleCanvas(page);
  }
  await centre(page, targets);
  await waitForBoard(page);
}

test("Board", async ({ page }, testInfo) => {
  await openBoard(page);
  const zoom = page.getByRole("toolbar", { name: "Zoom" });
  const before = await zoom.getByRole("button", { name: /%$/ }).innerText();
  await zoom.getByRole("button", { name: "Fit the board" }).click();
  await expect(zoom.getByRole("button", { name: /%$/ })).not.toHaveText(before);
  await waitForBoard(page);
  for (const id of SEED.screens) await expect(screenCard(page, id)).toBeInViewport();
  await expect(page.getByRole("group", { name: `Image ${SEED.items.image}` })).toBeInViewport();
  await expect(page.getByRole("group", { name: `Sticky: ${SEED.items.sticky}` })).toBeInViewport();
  await expect(page.getByRole("button", { name: /^Board note #\d+:/ })).toBeInViewport();
  await shot(page, testInfo, "board-fit");
});

test("Board lane", async ({ page }, testInfo) => {
  await openBoard(page);
  await hideComments(page);
  const settings = lane(page, SETTINGS_LANE);
  await expect(settings).toBeVisible();
  // The lane's head and its screens (the Settings flow reaches dashboard, then settings).
  await frame(page, [settings.locator(".lane__head"), screenCard(page, "dashboard"), screenCard(page, "settings")]);
  await expect(settings.getByText("e2e/settings.spec.ts")).toBeInViewport();
  await expect(screenCard(page, "settings")).toBeInViewport();
  await shot(page, testInfo, "board-lane");

  // Literal names (not built from SETTINGS_LANE): flow discovery takes the step label of the next shot from them.
  await settings.getByRole("button", { name: "More actions for Settings" }).click();
  const menu = page.getByRole("menu", { name: "Settings actions" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /Recapture this flow/ })).toBeVisible();
  await shot(page, testInfo, "board-lane-menu");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

test("Board screen card hover", async ({ page }, testInfo) => {
  await openBoard(page);
  const card = screenCard(page, "dashboard");
  await frame(page, [card]);
  const ask = card.getByRole("button", { name: /^Ask T3 about Dashboard/ });
  await expect(ask).toHaveCSS("opacity", "0");
  await card.getByText("Dashboard", { exact: true }).hover();
  await expect(ask).toHaveCSS("opacity", "1");
  await shot(page, testInfo, "board-card-hover");
  await parkMouse(page);
  await expect(ask).toHaveCSS("opacity", "0");
});

test("Board compare refs", async ({ page }, testInfo) => {
  // Every screen at the first commit and at main (the restyle), side by side: only the dashboard changed.
  await prepare(page);
  await page.goto(`/p/${PROJECT}/board?ref=main~1&compare=main`);
  await waitForApp(page);
  const bar = page.getByRole("status").filter({ hasText: "Back to working tree" });
  await expect(bar).toContainText("main~1");
  await expect(bar).toContainText("1 changed screen · 0 new · 0 gone");
  const pairs = page.locator("article.cmp-pair");
  await expect(pairs).toHaveCount(1);
  const dashboard = pairs.filter({ has: page.getByRole("button", { name: "Dashboard", exact: true }) });
  await expect(dashboard.getByText(/^\d+(\.\d+)?% changed$/)).toBeVisible();
  await expect(dashboard.getByRole("img")).toHaveCount(2);
  await waitForImages(page);
  await parkMouse(page);
  await shot(page, testInfo, "board-compare-refs");

  await page.getByRole("radio", { name: "Every screen" }).click();
  await expect(pairs).toHaveCount(SEED.screens.length);
  await expect(page.getByText("Unchanged")).toHaveCount(SEED.screens.length - 1);
  await waitForImages(page);
  await parkMouse(page);
  await shot(page, testInfo, "board-compare-refs-all");
});

test("Board right-click menu", async ({ page }, testInfo) => {
  await openBoard(page);
  // An empty spot of the whiteboard: below the last lane.
  const last = await lane(page, SIGN_IN_LANE).boundingBox();
  if (!last) throw new Error("the Sign in lane is not on screen");
  const at = { x: last.x + 220, y: last.y + last.height + 90 };
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.classList.contains("react-flow__pane") ?? false, at)).toBe(true);
  await page.mouse.click(at.x, at.y, { button: "right" });
  const menu = page.getByRole("menu", { name: "Board menu" });
  await expect(menu).toBeVisible();
  for (const item of ["Add sticky", "Annotate", "Comment here", "Fit the board"]) await expect(menu.getByRole("menuitem", { name: new RegExp(`^${item}`) })).toBeVisible();
  await shot(page, testInfo, "board-menu");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

test("Board screen card menu", async ({ page }, testInfo) => {
  await openBoard(page);
  const card = screenCard(page, "login");
  const image = card.getByRole("img", { name: /^Login \(/ });
  await expect(image).toBeVisible();
  await image.click({ button: "right", position: { x: 40, y: 30 } });
  const menu = page.getByRole("menu", { name: "Login: screen menu" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /^Comment here/ })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /^Recapture/ })).toBeVisible();
  await page.mouse.move(2, 898);
  await shot(page, testInfo, "board-screen-menu");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

test("Board items and annotations", async ({ page }, testInfo) => {
  await openBoard(page);
  await hideComments(page);
  const sticky = page.getByRole("group", { name: `Sticky: ${SEED.items.sticky}` });
  const image = page.getByRole("group", { name: `Image ${SEED.items.image}` });
  const note = page.getByRole("button", { name: /^Board note #\d+:/ });
  const arrow = page.getByRole("img", { name: "Arrow on the board" });
  // Every board item, the board note and the arrow from it to the Settings card it is about. The label and the text
  // block are framed but not asserted visible: today the board never shows them. Their canvas nodes have no height
  // (it is measured), and itemNodes() in web/src/board/BoardItems.tsx rebuilds them on every render without the
  // measured size, so React Flow keeps them `visibility: hidden`. The shot shows them once that is fixed.
  const items = await page.locator(".react-flow__node-item").all();
  expect(items).toHaveLength(Object.keys(SEED.items).length);
  await frame(page, [...items, note, arrow, screenCard(page, "settings")]);
  for (const el of [sticky, image, note, arrow]) await expect(el).toBeInViewport();
  await expect(note).toContainText(SEED.note.text);
  await expect(image.getByRole("img", { name: SEED.items.image })).toBeVisible();
  await shot(page, testInfo, "board-items");
});

test("Board annotate mode", async ({ page }, testInfo) => {
  await openBoard(page);
  const bar = page.getByRole("toolbar", { name: "Annotate" });
  await expect(bar).toHaveCount(0);
  await page.keyboard.press("d");
  await expect(bar).toBeVisible();
  for (const tool of [/^Pen$/, /^Ellipse/, /^Arrow/]) await expect(bar.getByRole("button", { name: tool })).toBeVisible();
  await expect(page.getByRole("img", { name: "Ellipse on the board" })).toBeVisible();
  await parkMouse(page);
  await shot(page, testInfo, "board-annotate");
  await bar.getByRole("button", { name: "Done" }).click();
  await expect(bar).toHaveCount(0);
});

test("Board top bar", async ({ page }) => {
  await openBoard(page);
  const bar = page.locator(".board-topbar");
  // Commenting, drawing and exploring live in comment mode and the Capture menu, not in the bar.
  for (const gone of [/^Annotate$/, /^Explore with T3$/, /^Comments, \d+ open$/]) await expect(bar.getByRole("button", { name: gone })).toHaveCount(0);
  await expect(bar.getByRole("group", { name: /^Show the lanes of one role$/ })).toHaveCount(0);
  await bar.getByRole("button", { name: /^Capture/ }).click();
  await expect(page.getByRole("menuitem", { name: /^Explore with T3/ })).toBeVisible();
  await page.keyboard.press("Escape");
  // The side panel's tabs keep their labels at the default width.
  const tabs = page.getByRole("tablist", { name: /^Side panel$/ });
  for (const t of ["Comments", "Threads"]) await expect(tabs.getByRole("tab", { name: t })).toBeVisible();
});

/** Closes the side panel beside the board (more room for the canvas). */
async function hideComments(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Hide the side panel" }).click();
  await expect(page.getByRole("button", { name: /^Show the side panel/ })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByPlaceholder("Search text, author, screen, #n")).toBeHidden();
  await waitForBoard(page);
}

/** Every image on the page that is in view has loaded. */
async function waitForImages(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll<HTMLImageElement>("img")].every((img) => {
        const r = img.getBoundingClientRect();
        const inView = r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
        return !inView || (img.complete && img.naturalWidth > 0);
      }),
    undefined,
    { timeout: 20_000 },
  );
}
