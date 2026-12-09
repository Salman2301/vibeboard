// vibeboard: Version viewer
// A screen opened in the version viewer: its current version, an older one, two versions compared side by side
// and as a pixel diff, Inspect with the element inspector, the inspector's Components tab and its Code action.
// The seeded "dashboard" has 2 versions (v2: the restyle, an unexpected change). The demo app is plain HTML, so its
// element maps carry no React components or sources: the Components tab and Code say so. (The code viewer opened
// at a line is design-tab.spec.ts's.) Read-only: nothing here changes the board (no comment, no Intended, no save).
// The first test's title is the lane's title. String literals in getBy*/click are the board's step labels (the
// step before each shot): checks use regexes or variables. Values that change with every seed (the capture's
// time and date, commit SHAs) are painted over before a shot.
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { BoardScreen, ElementMap, MapElement, ScreenDetail } from "../src/shared/types.ts";
import { apiGet, openBoard, openScreen, parkMouse, PROJECT, screenCard, SEED, shot } from "./vibeboard.ts";

const SCREEN = SEED.twoVersions; // "dashboard"
const TITLE = "Dashboard";

/**
 * The capture's time in the info bar, its SHA, and each strip card's date and SHA: they change with every seed. Each
 * becomes a neutral bar; the time's bar has a fixed width, so what follows it in the bar doesn't move with its length.
 */
const VOLATILE = [".vv-info__title + .vv-info__meta", ".vv-info code", ".vcard__label + .vcard__meta"];
const PAINT_OVER = `
  ${VOLATILE.join(", ")} { background: rgba(128, 128, 128, 0.3) !important; border-radius: 3px; }
  ${VOLATILE.flatMap((s) => [s, `${s} *`]).join(", ")} { color: transparent !important; -webkit-text-fill-color: transparent !important; }
  ${VOLATILE.map((s) => `${s} *`).join(", ")} { background: transparent !important; border-color: transparent !important; }
  ${VOLATILE.map((s) => `${s} svg`).join(", ")} { visibility: hidden; }
  ${VOLATILE[0]} { flex: none; width: 150px; overflow: hidden; white-space: nowrap; }`;

/** The dashboard as the board has it now (an earlier flow may have recaptured it or made the call on it). */
async function dashboard(): Promise<{ latest: number; unexpected: boolean; mapHash: string }> {
  const detail = await apiGet<ScreenDetail>(`/api/p/${PROJECT}/screens/${SCREEN}`);
  const last = detail.versions.at(-1);
  if (!last || detail.versions.length < 2) throw new Error(`${SCREEN} needs 2 versions, it has ${detail.versions.length}`);
  if (!last.mapHash) throw new Error(`the latest ${SCREEN} shot has no element map`);
  const board = await apiGet<{ screens: BoardScreen[] }>(`/api/p/${PROJECT}/board`);
  const unexpected = !!board.screens.find((s) => s.id === SCREEN)?.badges.includes("unexpected");
  return { latest: last.version ?? detail.versions.length, unexpected, mapHash: last.mapHash };
}

/** The viewer dialog of the dashboard. */
function viewerOf(page: Page): Locator {
  return page.getByRole("dialog", { name: `Versions of ${TITLE}` });
}

/**
 * The viewer is up on its stage with every image loaded (the shot, the strip's thumbnails, a diff), the values that
 * change with every seed painted over and the pointer parked.
 */
async function settleViewer(page: Page): Promise<void> {
  const viewer = viewerOf(page);
  await expect(viewer).toBeVisible();
  await expect(viewer.locator(".vv-stage__center")).toHaveCount(0);
  await page.waitForFunction(
    () => {
      const imgs = [...document.querySelectorAll<HTMLImageElement>(".vv img")];
      return imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0);
    },
    undefined,
    { timeout: 20_000 },
  );
  await expect(viewer.locator(".vv-info code")).toBeVisible();
  await page.addStyleTag({ content: PAINT_OVER });
  await parkMouse(page);
  await page.waitForLoadState("networkidle").catch(() => {});
}

/** The viewer opened on the latest version (the URL carries it). */
async function viewerOn(page: Page, latest: number): Promise<Locator> {
  await expect(page).toHaveURL(new RegExp(`[?&]v=${latest}\\b`));
  await settleViewer(page);
  return viewerOf(page);
}

/** The board flown to the dashboard, then its version pill: the viewer on the latest version. */
async function openViewer(page: Page, latest: number): Promise<Locator> {
  const card = await openScreen(page, PROJECT, SCREEN);
  await card.getByRole("button", { name: /Open the version viewer$/ }).click();
  return viewerOn(page, latest);
}

/** With Inspect on, a click on the first stat number of the latest shot (the restyled "4"): the inspector shows it. */
async function pickStat(page: Page, viewer: Locator, mapHash: string): Promise<{ inspector: Locator; el: MapElement }> {
  await expect(viewer.getByRole("button", { name: /^Inspect$/ })).toHaveAttribute("aria-pressed", "true");
  const inspector = viewer.getByRole("complementary", { name: /^Element inspector$/ });
  await expect(inspector.getByText(/^Click an element on the screenshot to see its selector/)).toBeVisible();

  const map = await apiGet<ElementMap>(`/api/p/${PROJECT}/maps/${mapHash}`);
  const el = map.elements.find((e) => e.tag === "div" && e.text === "4");
  if (!el) throw new Error(`no stat number in the ${SCREEN} map`);
  const box = await viewer.locator(".el-overlay--inspect").boundingBox();
  if (!box) throw new Error("the inspect overlay has no box");
  const s = box.width / map.page.w;
  const [x, y, w, h] = el.box;
  const at = { x: box.x + (x + w / 2) * s, y: box.y + (y + h / 2) * s };
  // The overlay outlines what is under the pointer once its map is in: hover until it does.
  await expect(async () => {
    await page.mouse.move(at.x + 2, at.y);
    await page.mouse.move(at.x, at.y);
    await expect(viewer.locator(".el-outline--hover")).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await page.mouse.click(at.x, at.y);
  await expect(inspector.getByRole("heading", { name: /^div · 4$/ })).toBeVisible();
  await parkMouse(page);
  await expect(viewer.locator(".el-outline--selected")).toBeVisible();
  return { inspector, el };
}

test("Version viewer", async ({ page }, testInfo) => {
  const { latest, unexpected } = await dashboard();
  const card = await openScreen(page, PROJECT, SCREEN);
  await card.getByLabel("Open the version viewer").click();
  const viewer = await viewerOn(page, latest);
  await expect(viewer.getByRole("heading", { name: TITLE })).toBeVisible();
  await expect(viewer.getByText(`${latest} versions`, { exact: true })).toBeVisible();
  await expect(viewer.locator(".vv-figure figcaption")).toContainText("Latest");
  await expect(viewer.getByRole("img", { name: `${TITLE}, v${latest}` })).toBeVisible();
  if (unexpected) {
    // The restyle changed it unexpectedly: the owner's call on it.
    await expect(viewer.getByText(/^Unexpected change$/)).toBeVisible();
    await expect(viewer.getByRole("button", { name: /^Intended$/ })).toBeVisible();
    await expect(viewer.getByRole("button", { name: /^Send to T3$/ })).toBeVisible();
  }
  const strip = viewer.getByRole("list", { name: /^Versions$/ });
  await expect(strip.getByRole("button")).toHaveCount(latest);
  await expect(strip.getByRole("button", { name: `v${latest}`, exact: true })).toHaveAttribute("aria-pressed", "true");
  await shot(page, testInfo, "viewer-current");
});

test("Older version", async ({ page }, testInfo) => {
  const { latest } = await dashboard();
  const viewer = await openViewer(page, latest);
  const older = `v${latest - 1}`;
  await viewer.getByRole("button", { name: "Older version" }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]v=${latest - 1}\\b`));
  const strip = viewer.getByRole("list", { name: /^Versions$/ });
  await expect(strip.getByRole("button", { name: older, exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(viewer.getByRole("img", { name: `${TITLE}, ${older}` })).toBeVisible();
  await expect(viewer.locator(".vv-figure figcaption")).toContainText(/^Version/);
  await expect(viewer.getByRole("button", { name: /^Newer version$/ })).toBeEnabled();
  await settleViewer(page);
  await shot(page, testInfo, "viewer-older-version");
});

test("Compare side by side", async ({ page }, testInfo) => {
  const { latest } = await dashboard();
  const viewer = await openViewer(page, latest);
  await viewer.getByRole("radiogroup", { name: "Viewer mode" }).getByRole("radio", { name: "Side by side" }).click();
  await expect(viewer.locator(".vv-side .vv-figure")).toHaveCount(2);
  // A is the version before B (the latest).
  await expect(viewer.getByLabel(/^A$/).locator("option:checked")).toHaveText(`v${latest - 1}`);
  await expect(viewer.getByLabel(/^B$/).locator("option:checked")).toHaveText(`v${latest}`);
  await expect(viewer.getByRole("img", { name: `${TITLE}, v${latest - 1}` })).toBeVisible();
  await expect(viewer.getByRole("img", { name: `${TITLE}, v${latest}` })).toBeVisible();
  await settleViewer(page);
  await shot(page, testInfo, "viewer-compare-side");
});

test("Pixel diff", async ({ page }, testInfo) => {
  const { latest } = await dashboard();
  const viewer = await openViewer(page, latest);
  await viewer.getByRole("radiogroup", { name: "Viewer mode" }).getByRole("radio", { name: "Pixel diff" }).click();
  const a = `v${latest - 1}`;
  const b = `v${latest}`;
  await expect(viewer.getByRole("img", { name: `Pixel diff between ${a} and ${b}` })).toBeVisible({ timeout: 20_000 });
  await expect(viewer.getByText(/% of pixels changed$/)).toBeVisible();
  await expect(viewer.getByText(`${a} → ${b}`, { exact: true })).toBeVisible();
  await settleViewer(page);
  await shot(page, testInfo, "viewer-compare-diff");
});

test("Inspect an element", async ({ page }, testInfo) => {
  const { latest, mapHash } = await dashboard();
  const viewer = await openViewer(page, latest);
  await viewer.getByRole("button", { name: "Inspect", exact: true }).click();
  const { inspector, el } = await pickStat(page, viewer, mapHash);
  const [x, y, w, h] = el.box;
  await expect(inspector.getByText(`${Math.round(w)} × ${Math.round(h)} px at ${Math.round(x)}, ${Math.round(y)}`)).toBeVisible();
  await expect(inspector.locator(".el-insp__v code").first()).toHaveText(el.selector);
  // The restyle's numbers: 40px, 800, the accent.
  const styles = inspector.locator(".el-insp__styles");
  await expect(styles).toContainText("font-size40px");
  await expect(styles).toContainText("font-weight800");
  await expect(styles).toContainText("rgb(108, 140, 255)");
  await expect(inspector.getByRole("button", { name: /^Code$/ })).toBeVisible();
  await expect(inspector.getByRole("button", { name: /^Comment on this element$/ })).toBeVisible();
  await shot(page, testInfo, "viewer-inspect");
});

test("Components tab", async ({ page }, testInfo) => {
  // The screen menu's Components opens the viewer inspecting, on the Components tab.
  await openBoard(page, PROJECT, { screen: SCREEN });
  const shotArea = screenCard(page, SCREEN).locator(".shot-frame__viewport");
  const box = await shotArea.boundingBox();
  if (!box) throw new Error(`the ${SCREEN} card has no shot`);
  // An empty spot of the shot (below the stat cards, clear of the pin and the annotations).
  await shotArea.click({ button: "right", position: { x: box.width * 0.75, y: box.height * 0.8 } });
  const menu = page.getByRole("menu", { name: `${TITLE}: screen menu` });
  await menu.getByRole("menuitem", { name: "Components" }).click();
  await settleViewer(page);
  const viewer = viewerOf(page);
  await expect(viewer.getByRole("button", { name: /^Inspect$/ })).toHaveAttribute("aria-pressed", "true");
  const inspector = viewer.getByRole("complementary", { name: /^Element inspector$/ });
  await expect(inspector.getByRole("radiogroup", { name: /^Inspector$/ }).getByRole("radio", { name: /^Components$/ })).toHaveAttribute("aria-checked", "true");
  // Pulse is plain HTML: its maps record no React components.
  await expect(inspector.getByText(/^No React components were recorded for this screenshot/)).toBeVisible();
  await shot(page, testInfo, "viewer-components");
});

test("Code", async ({ page }, testInfo) => {
  const { latest, mapHash } = await dashboard();
  const viewer = await openViewer(page, latest);
  await viewer.getByRole("button", { name: /^Inspect$/ }).click();
  const { inspector } = await pickStat(page, viewer, mapHash);
  await inspector.getByRole("button", { name: "Code", exact: true }).click();
  // No component and no source in the map: Code says so instead of opening the code viewer.
  await expect(page.getByRole("status").filter({ hasText: /No React component or source was recorded for this element\./ })).toBeVisible();
  await expect(page).not.toHaveURL(/[?&]code=/);
  await expect(page.getByRole("dialog", { name: /^Code of / })).toHaveCount(0);
  await parkMouse(page);
  await shot(page, testInfo, "viewer-code-no-source");
});
