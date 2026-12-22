// The shot runtime: the part of the Playwright shot() helper that ships with vibeboard. The helper in the
// repo (e2e/vibeboard.ts) imports it from $VIBEBOARD_SHOT_RUNTIME, so shots and element maps get better
// with the daemon without rewriting the user's files. It runs inside the user's test process (any
// Playwright version, any Node the repo uses): plain JavaScript, Node built-ins only (pngjs, from
// vibeboard's own install, only to join two pictures), and it must never fail a test that would pass.
//
// capture() takes the whole shot (helpers since capture keys): the page from its top, dev overlays and
// capture.hide hidden, an app's scrolling main area unrolled, cut at maxScreens screen heights, fixed
// elements only on the first screen. It attaches "vibeboard:<name>" (the PNG), "vibeboard-capture:<name>"
// (the settings it was taken with: src/runner/capture-key.ts) and the map, all from one state of the page.
//
// captureMap() attaches "vibeboard-map:<name>" (application/json): what the screenshot shows, element by
// element (box, role, name, selector, React components, source, key styles), the same-origin link paths
// and Playwright's aria snapshot. src/board/maps.ts validates and stores it. Older helpers take their own
// screenshot and call it right after.
//
// React (dev builds): a table of the component instances on the screen (owner, enclosing parent, where
// each renders its JSX and where its owner renders it), each element pointing at its innermost owner and
// enclosing instance. React 18 gives exact sources (_debugSource); React 19 gives owner stacks of
// generated code, mapped back here through the dev server's source maps within a time budget.
//
// Open mode (VIBEBOARD_OPEN_AT, "open a screen to test it"): the run replays a flow up to one screen and
// hands the headed browser to the owner. Screens on the way there get no picture and no map; at that
// screen capture() / captureMap() hold the test until the owner is done (see holdOpen).
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_ELEMENTS = 1500;
const MAX_ARIA = 100_000;
const MASK = "•••";
/** Component instances per map (mirrors MAX_INSTANCES in walkDom and src/board/maps.ts). */
const MAX_COMPONENTS = 3000;

/** Version of capture()'s pipeline, part of every shot's capture key (1 is the repo helper's own screenshot). */
export const CAPTURE_RUNTIME = 2;
/** A full-page shot stops after this many screen heights (VIBEBOARD_CAPTURE maxScreens overrides it). */
export const MAX_SCREENS = 10;
/** Dev overlays no screen should show: TanStack Router and Query devtools (v5, v4), Vite's error overlay, Next.js's dev indicator. */
export const DEFAULT_HIDE = [".TanStackRouterDevtools", ".tsqd-parent-container", ".ReactQueryDevtools", "vite-error-overlay", "nextjs-portal"];
/** Marks the fixed elements of the first screen while the rest of the page is taken without them. */
const PINNED_ATTR = "data-vibeboard-pinned";
/** Layout after a resize or a scroll: two frames, then this long for what reacts late (virtual lists, lazy images). */
const SETTLE_MS = 100;
/** How long a shot waits for the page's network to go quiet before it is taken anyway. */
export const NETWORK_IDLE_MS = 5_000;
/** Unrolling a main area that grows as it is shown (virtual lists): at most this many resizes. */
const MAX_EXPANSIONS = 3;
const SHOT_OPTS = { animations: "disabled", caret: "hide" };

// Mirrors src/runner/redact.ts DEFAULT_SECRET_NAMES: env values under these names never reach a map.
const SECRET_NAME = /PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_KEY|CREDENTIAL|^DATABASE_URL$|_DSN$/i;
const MIN_SECRET_LENGTH = 4;

// Mirrors src/board/maps.ts: what production-data masking treats as personal data.
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
const PHONE_LIKE = /\+?\(?\d[\d\s().-]{7,}\d/g;
const DATE_LIKE = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$|^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/;
/** Roles that keep their text with production data: what an agent needs to act, never the records shown. */
const KEEP_TEXT_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem", "menuitemcheckbox",
  "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem", "heading",
]);
/** Aria roles whose snapshot line ends in the field's value: the value is dropped, always. */
const VALUE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);

/**
 * Attach the element map of what `page` shows as "vibeboard-map:<name>". Call it right after the screenshot,
 * with the same fullPage. Never throws: a page it cannot read just has no map.
 */
export async function captureMap(page, testInfo, name, opts = {}) {
  await mapOf(page, testInfo, name, opts);
  await stopWhenDone(testInfo, name);
}

async function mapOf(page, testInfo, name, opts = {}) {
  const openAt = process.env.VIBEBOARD_OPEN_AT;
  if (openAt) {
    if (String(name) === openAt) await holdOpen(page, testInfo, process.env.VIBEBOARD_OPEN_DIR ?? testInfo.outputDir);
    return;
  }
  try {
    const fullPage = opts.fullPage ?? true;
    const production = process.env.VIBEBOARD_PRODUCTION_DATA === "1";
    const raw = await page.evaluate(walkDom, { max: MAX_ELEMENTS, fullPage, production });
    await attachMap(page, testInfo, name, { ...raw, hidden: null, cut: null, fold: null }, production);
  } catch (error) {
    console.warn(`vibeboard: no element map for "${name}": ${firstLine(error)}`);
  }
}

/**
 * Scoped captures (VIBEBOARD_STOP_AFTER, `{<absolute spec path>: [shot names]}`, set by the daemon when a turn-end capture
 * covers the asked screens only): the shot names this spec has to take before it stops, or null when it runs in full.
 */
export function stopPlan(env, file) {
  let plan;
  try {
    plan = JSON.parse(env.VIBEBOARD_STOP_AFTER || "null");
  } catch {
    return null;
  }
  if (!plan || typeof plan !== "object" || Array.isArray(plan) || typeof file !== "string") return null;
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const mine = real(file);
  for (const [path, names] of Object.entries(plan)) {
    if (real(path) === mine && Array.isArray(names)) {
      const list = names.filter((n) => typeof n === "string");
      return list.length ? list : null;
    }
  }
  return null;
}

const stopSeen = new WeakMap();

/**
 * After the last asked screenshot of a scoped capture the test stops: it is skipped, with a "vibeboard-stop"
 * attachment so the daemon counts it as a flow that passed up to there.
 */
async function stopWhenDone(testInfo, name) {
  const names = stopPlan(process.env, testInfo.file);
  if (!names || !names.includes(String(name))) return;
  const seen = stopSeen.get(testInfo) ?? new Set();
  seen.add(String(name));
  stopSeen.set(testInfo, seen);
  if (!names.every((n) => seen.has(n))) return;
  await testInfo.attach("vibeboard-stop", { body: "stopped after the asked screens", contentType: "text/plain" });
  testInfo.skip(true, "vibeboard: stopped after the asked screens");
}

const firstLine = (error) => (error instanceof Error ? error.message.split("\n")[0] : String(error));

async function attachMap(page, testInfo, name, raw, production) {
  const resolved = await resolveSources(page, raw);
  const map = sanitize({ ...resolved, aria: await ariaOf(page) }, { secrets: secretValues(process.env), production, cwd: process.cwd() });
  const file = testInfo.outputPath(`vibeboard-map-${String(name).replace(/[^\w.-]+/g, "_")}.json`);
  await writeFile(file, JSON.stringify(map));
  await testInfo.attach(`vibeboard-map:${name}`, { path: file, contentType: "application/json" });
}

// ------------------------------------------------------------------ capture

/**
 * The capture settings of this run: the built-in dev-overlay hides plus VIBEBOARD_CAPTURE's
 * (`{hide?: string[], maxScreens?: number, devices?: {<id>: object}, device?: object}`, set by the daemon from
 * capture.hide, the board's "Hide in captures" and the app's devices). The device is the one the Playwright
 * project runs ("<project>@<device>", src/runner/playwright.ts), else `device`. Junk in it is ignored, never fatal.
 */
export function captureSettings(env, projectName) {
  let config = {};
  try {
    const parsed = JSON.parse(env.VIBEBOARD_CAPTURE || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed;
  } catch {}
  const extra = Array.isArray(config.hide) ? config.hide.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()) : [];
  const maxScreens = typeof config.maxScreens === "number" && config.maxScreens >= 1 ? Math.min(100, Math.floor(config.maxScreens)) : MAX_SCREENS;
  const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const at = typeof projectName === "string" ? projectName.lastIndexOf("@") : -1;
  const own = at >= 0 && isObject(config.devices) ? config.devices[projectName.slice(at + 1)] : undefined;
  const device = isObject(own) ? own : isObject(config.device) ? config.device : null;
  return { hide: [...new Set([...DEFAULT_HIDE, ...extra])].slice(0, 200), maxScreens, device };
}

/**
 * Take the shot `name` of `page` and attach it as "vibeboard:<name>" with its capture settings and its element
 * map, picture and map from one state of the page (see the header). The page is left as it was found: scroll
 * positions and viewport restored. When the pipeline fails it falls back to a plain screenshot (as older
 * helpers take); only a page that cannot be photographed at all fails the test, as it always did.
 */
export async function capture(page, testInfo, name, opts = {}) {
  await shotOf(page, testInfo, name, opts);
  await stopWhenDone(testInfo, name);
}

async function shotOf(page, testInfo, name, opts = {}) {
  const openAt = process.env.VIBEBOARD_OPEN_AT;
  if (openAt) {
    if (String(name) === openAt) await holdOpen(page, testInfo, process.env.VIBEBOARD_OPEN_DIR ?? testInfo.outputDir);
    return;
  }
  const fullPage = opts.fullPage ?? true;
  const settings = captureSettings(process.env, testInfo.project?.name);
  const production = process.env.VIBEBOARD_PRODUCTION_DATA === "1";
  // A page that polls (a captcha, a live map) never goes quiet: shoot it as it is after a while.
  await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_MS }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  const file = testInfo.outputPath(`vibeboard-${name}.png`);
  let shot = null;
  try {
    shot = await shoot(page, { fullPage, production, ...settings });
  } catch (error) {
    console.warn(`vibeboard: a plain screenshot for "${name}": ${firstLine(error)}`);
  }
  if (shot) await writeFile(file, shot.png);
  else await page.screenshot({ path: file, fullPage, ...SHOT_OPTS });
  await testInfo.attach(`vibeboard:${name}`, { path: file, contentType: "image/png" });
  if (!shot) return mapOf(page, testInfo, name, { fullPage });
  // Without it the shot reads as the legacy pipeline's (which a fallback above is).
  const used = { runtime: CAPTURE_RUNTIME, device: settings.device, hide: settings.hide, maxScreens: settings.maxScreens };
  const usedFile = testInfo.outputPath(`vibeboard-capture-${String(name).replace(/[^\w.-]+/g, "_")}.json`);
  await writeFile(usedFile, JSON.stringify(used));
  await testInfo.attach(`vibeboard-capture:${name}`, { path: usedFile, contentType: "application/json" });
  if (!shot.map) return;
  try {
    await attachMap(page, testInfo, name, shot.map, production);
  } catch (error) {
    console.warn(`vibeboard: no element map for "${name}": ${firstLine(error)}`);
  }
}

const pngSize = (png) => ({ w: png.readUInt32BE(16), h: png.readUInt32BE(20) });

/**
 * The picture and the raw map: scrolled to the top (the page and its main scroller), hidden elements hidden
 * (counted first: the walk skips them), the main scroller unrolled by growing the viewport (as far as it grows), cut at
 * maxScreens. Chromium draws fixed elements of a page scrolled to its top once, where the first screen has
 * them; an unrolled viewport moves them (a bottom bar lands at the end), so then the first screen is taken
 * as seen and joined over the rest taken without them. map is null when the walk failed.
 */
async function shoot(page, { fullPage, production, hide, maxScreens }) {
  const prep = await page.evaluate(prepareCapture, { hide, fullPage });
  const viewport = page.viewportSize();
  const hideCss = prep.valid.map((s) => `:is(${s}), :is(${s}) * { visibility: hidden !important; }`).join("\n");
  const hideSel = prep.valid.length ? prep.valid.map((s) => `:is(${s})`).join(", ") : null;
  let expandedTo = null;
  try {
    if (prep.moved) await settle(page);
    const walk = async (args) => {
      try {
        return await page.evaluate(walkDom, { max: MAX_ELEMENTS, fullPage, production, hide: hideSel, attr: PINNED_ATTR, ...args });
      } catch (error) {
        console.warn(`vibeboard: no element map: ${firstLine(error)}`);
        return null;
      }
    };
    const meta = { viewport: prep.viewport, hidden: prep.hidden, cut: null, fold: fullPage ? prep.viewport.h : null };
    if (!fullPage) {
      const png = await page.screenshot({ ...SHOT_OPTS, style: hideCss });
      const map = await walk({});
      return { png, map: map && { ...map, ...meta } };
    }

    // The main scroller, unrolled: the fixed elements of the first screen first (taken as seen), then the viewport grown.
    let first = null;
    let pinnedMap = null;
    let remaining = 0;
    if (prep.scroller && viewport) {
      if (await page.evaluate(markPinned, { hide: hideSel, attr: PINNED_ATTR })) {
        first = await page.screenshot({ ...SHOT_OPTS, style: hideCss });
        pinnedMap = await walk({ pinned: "only", max: 300 });
      }
      const cap = maxScreens * viewport.height;
      let height = viewport.height;
      let client = prep.scroller.client;
      remaining = prep.scroller.extra;
      for (let i = 0; i < MAX_EXPANSIONS && remaining > 1 && height < cap; i++) {
        const before = height;
        height = Math.min(cap, height + Math.ceil(remaining));
        expandedTo = height;
        await page.setViewportSize({ width: viewport.width, height });
        await settle(page);
        const now = await page.evaluate(() => {
          const s = window.__vibeboardCapture?.main;
          return s ? { client: s.clientHeight, remaining: Math.max(0, s.scrollHeight - s.clientHeight - s.scrollTop) } : { client: 0, remaining: 0 };
        });
        // A main area of fixed height (or max-height) does not grow with the viewport: grown only as far as
        // it did, it is an ordinary scroll container with a marker for the rest, never a page of blank screens.
        const grew = now.client - client;
        if (grew < (height - before) / 2) {
          height = before + Math.max(0, grew);
          if (height <= viewport.height) {
            await page.setViewportSize(viewport);
            expandedTo = null;
            first = pinnedMap = null;
          } else {
            await page.setViewportSize({ width: viewport.width, height });
            expandedTo = height;
          }
          await settle(page);
          await page.evaluate(() => {
            if (window.__vibeboardCapture) window.__vibeboardCapture.main = null;
          });
          remaining = 0;
          break;
        }
        client = now.client;
        remaining = now.remaining;
      }
    }

    const doc = await page.evaluate(documentSize);
    const capH = Math.min(doc.h, maxScreens * prep.viewport.h);
    const full = doc.h + (remaining > 1 ? Math.round(remaining) : 0);
    meta.cut = full > capH ? full : null;
    const style = first ? `${hideCss}\n[${PINNED_ATTR}], [${PINNED_ATTR}] * { visibility: hidden !important; }` : hideCss;
    const clip = doc.h > capH ? { clip: { x: 0, y: 0, width: doc.w, height: capH } } : {};
    let png = await page.screenshot({ ...SHOT_OPTS, fullPage: true, ...clip, style });
    let map = await walk({ pinned: first ? "skip" : "all", limitH: capH, max: MAX_ELEMENTS - (pinnedMap?.elements.length ?? 0) });
    if (first) {
      const joined = await joinFirstScreen(first, png).catch((error) => {
        console.warn(`vibeboard: the first screen's fixed elements are left out: ${firstLine(error)}`);
        return null;
      });
      if (joined) {
        png = joined;
        if (map && pinnedMap) map = mergeWalks(map, pinnedMap);
      }
    }
    // The page's size is the picture's, whatever the layout said (comments and overlays scale by it).
    const size = pngSize(png);
    const dpr = map?.dpr ?? 1;
    return { png, map: map && { ...map, ...meta, page: { w: size.w / dpr, h: size.h / dpr } } };
  } finally {
    if (expandedTo !== null && viewport) {
      await page.setViewportSize(viewport).catch(() => {});
      await settle(page);
    }
    await page.evaluate(restoreCapture, PINNED_ATTR).catch(() => {});
  }
}

async function settle(page) {
  await page
    .evaluate(
      (ms) =>
        new Promise((resolve) => {
          // Frames do not come to a page in the background: the timer ends the wait then.
          const timer = setTimeout(resolve, ms + 500);
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => (clearTimeout(timer), resolve()), ms)));
        }).then(() => document.fonts.ready),
      SETTLE_MS,
    )
    .catch(() => {});
}

/** `first` (one screen, fixed elements as seen) over the top of `rest` (the whole page without them): pngjs, rows copied. */
async function joinFirstScreen(first, rest) {
  const mod = await import("pngjs");
  const PNG = mod.PNG ?? mod.default?.PNG;
  const top = PNG.sync.read(first);
  const out = PNG.sync.read(rest);
  const width = Math.min(top.width, out.width) * 4;
  const rows = Math.min(top.height, out.height);
  for (let y = 0; y < rows; y++) top.data.copy(out.data, y * out.width * 4, y * top.width * 4, y * top.width * 4 + width);
  return PNG.sync.write(out);
}

/**
 * Two walks as one map: `extra`'s elements after `main`'s, their indices, styles and component instances
 * renumbered. An instance both walks reached (the app shell around both) is one row: walkDom gives an
 * instance the same id in every walk of a capture. Instances that only look alike (siblings rendered by
 * one `.map()`) stay apart.
 */
function mergeWalks(main, extra) {
  const styles = [...main.styles];
  const styleIndex = new Map(styles.map((s, i) => [JSON.stringify(s), i]));
  const styleOf = (i) => {
    const key = JSON.stringify(extra.styles[i] ?? {});
    if (!styleIndex.has(key)) {
      styleIndex.set(key, styles.length);
      styles.push(extra.styles[i] ?? {});
    }
    return styleIndex.get(key);
  };
  const { components, renumber } = mergeComponents(main.components, extra.components);
  const n = main.elements.length;
  const elements = [
    ...main.elements,
    ...extra.elements.map((e) => {
      const el = { ...e, i: e.i + n, parent: e.parent === null ? null : e.parent + n, style: typeof e.style === "number" ? styleOf(e.style) : e.style };
      if ("c" in e) el.c = renumber(e.c);
      if ("p" in e) el.p = renumber(e.p);
      return el;
    }),
  ];
  const merged = { ...main, elements, styles, scrollers: [...main.scrollers, ...extra.scrollers], react: mergeReact(main.react, extra.react) };
  if (components) merged.components = components;
  return merged;
}

/** Instance tables of two walks as one (see mergeWalks); `renumber` takes an index of `extra`'s to the merged table's. */
function mergeComponents(main, extra) {
  if (!Array.isArray(extra)) return { components: main, renumber: () => null };
  const rows = Array.isArray(main) ? [...main] : [];
  // By the instance's id only: rows without one (no capture state) are never merged.
  const idOf = (r) => (typeof r.id === "number" ? r.id : null);
  const index = new Map(rows.flatMap((r, i) => (idOf(r) === null ? [] : [[idOf(r), i]])));
  const to = [];
  for (const r of extra) {
    const known = idOf(r) === null ? undefined : index.get(idOf(r));
    if (known !== undefined) {
      if (!rows[known].own && r.own) rows[known] = { ...rows[known], own: r.own };
      to.push(known);
    } else if (rows.length < MAX_COMPONENTS) {
      if (idOf(r) !== null) index.set(idOf(r), rows.length);
      to.push(rows.length);
      rows.push({ ...r, owner: r.owner === null ? null : (to[r.owner] ?? null), parent: r.parent === null ? null : (to[r.parent] ?? null) });
    } else to.push(null);
  }
  return { components: rows, renumber: (i) => (typeof i === "number" ? (to[i] ?? null) : null) };
}

function mergeReact(a, b) {
  if (!a || !b) return a ?? b ?? null;
  return { dev: a.dev || b.dev, version: a.version ?? b.version };
}

// In the page (Playwright sends their source): self-contained.

/**
 * Before the shot: count what the hide list hides (the walk never sees it), find the main scroller (the
 * document does not scroll, a container that fills most of the screen does), remember the scroll
 * positions and go to the top. Kept in window.__vibeboardCapture until restoreCapture.
 */
function prepareCapture({ hide, fullPage }) {
  const valid = [];
  for (const selector of hide) {
    try {
      document.querySelector(selector);
      valid.push(selector);
    } catch {}
  }
  const any = valid.length ? valid.map((s) => `:is(${s})`).join(", ") : null;
  const visible = (el) => !el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  let count = 0;
  const selectors = [];
  for (const selector of valid) {
    let matched = 0;
    for (const el of document.querySelectorAll(selector)) if (visible(el) && !el.parentElement?.closest(any)) matched++;
    count += matched;
    if (matched) selectors.push(selector);
  }

  const root = document.scrollingElement ?? document.documentElement;
  // With the root's overflow visible, body's overflow is the viewport's (body{overflow-x:hidden} reads as auto): not a container.
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyIsViewport = rootStyle.overflowX === "visible" && rootStyle.overflowY === "visible";
  let scroller = null;
  // A document that scrolls a little (a stray margin) still leaves the page to a main scroller.
  if (fullPage && root.scrollHeight - root.clientHeight < innerHeight * 0.1) {
    let best = 0;
    let seen = 0;
    for (const el of document.querySelectorAll("body, body *")) {
      if (++seen > 25_000) break;
      if (el === document.scrollingElement || (el === document.body && bodyIsViewport)) continue;
      if (el.scrollHeight - el.clientHeight <= 1) continue;
      if (!/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) continue;
      if (any && el.closest(any)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < innerWidth * 0.5 || r.height < innerHeight * 0.5) continue;
      if (r.width * r.height > best) {
        best = r.width * r.height;
        scroller = el;
      }
    }
  }
  // main: the scroller while it is unrolled (shoot drops it when it does not grow); scroller: whose scroll comes back.
  const state = { x: scrollX, y: scrollY, scroller, main: scroller, top: scroller?.scrollTop ?? 0, left: scroller?.scrollLeft ?? 0 };
  window.__vibeboardCapture = state;
  const moved = fullPage && (scrollX !== 0 || scrollY !== 0 || state.top !== 0);
  // Instant: a page with scroll-behavior: smooth would still be on its way when the shot is taken.
  if (fullPage) {
    scrollTo({ left: 0, top: 0, behavior: "instant" });
    scroller?.scrollTo({ left: state.left, top: 0, behavior: "instant" });
  }
  return {
    valid,
    hidden: { count, selectors },
    viewport: { w: innerWidth, h: innerHeight },
    scroller: scroller ? { extra: scroller.scrollHeight - scroller.clientHeight, client: scroller.clientHeight } : null,
    moved,
  };
}

/**
 * Mark the fixed (and bottom-sticky) elements the first screen shows; how many. Never one that holds the
 * main scroller (a fixed full-screen app shell, a dialog): that is the content being unrolled, so only
 * the fixed elements inside it beside the scroller are marked.
 */
function markPinned({ hide, attr }) {
  const scroller = window.__vibeboardCapture?.main;
  let marked = 0;
  for (const el of document.querySelectorAll("body *")) {
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed" && !(cs.position === "sticky" && cs.bottom !== "auto")) continue;
    if (el.parentElement?.closest(`[${attr}]`) || (hide && el.closest(hide))) continue;
    if (scroller && el.contains(scroller)) continue;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
    el.setAttribute(attr, "");
    marked++;
  }
  return marked;
}

function documentSize() {
  const doc = document.documentElement;
  return {
    w: Math.max(doc.scrollWidth, document.body?.scrollWidth ?? 0, innerWidth),
    h: Math.max(doc.scrollHeight, document.body?.scrollHeight ?? 0, innerHeight),
  };
}

function restoreCapture(attr) {
  const state = window.__vibeboardCapture;
  delete window.__vibeboardCapture;
  for (const el of document.querySelectorAll(`[${attr}]`)) el.removeAttribute(attr);
  if (!state) return;
  state.scroller?.scrollTo({ left: state.left, top: state.top, behavior: "instant" });
  scrollTo({ left: state.x, top: state.y, behavior: "instant" });
}

// ------------------------------------------------------------------ open mode

const OPEN_POLL_MS = 400;
/** In-page activity is reported at most this often (it only moves the idle timer). */
const ACTIVITY_EVERY_MS = 5000;

/**
 * The screen to test is reached: no test timeout, the page in front, `<dir>/ready` written for the
 * runner ({at, browser: its executable}), then wait until the page or browser is closed or the runner writes `<dir>/stop` (Done
 * testing, idle). Input in the page touches `<dir>/active` so the runner can tell idle from in use.
 * On stop the browser context closes, so the flow's later steps fail at once and the run ends without
 * doing more. Never throws.
 */
export async function holdOpen(page, testInfo, dir) {
  try {
    testInfo.setTimeout(0);
    await page.bringToFront().catch(() => {});
    await watchActivity(page, join(dir, "active"));
    // The browser's executable lets the runner bring its app to the front (bringToFront only picks the tab).
    const browser = page.context().browser()?.browserType().executablePath() ?? null;
    await writeFile(join(dir, "ready"), JSON.stringify({ at: new Date().toISOString(), browser }));
    const stopped = await new Promise((resolve) => {
      let timer = null;
      const finish = (byStop) => {
        clearInterval(timer);
        resolve(byStop);
      };
      timer = setInterval(() => existsSync(join(dir, "stop")) && finish(true), OPEN_POLL_MS);
      page.once("close", () => finish(false));
      page.context().once("close", () => finish(false));
      page.context().browser()?.once("disconnected", () => finish(false));
    });
    if (stopped) await page.context().close().catch(() => {});
  } catch (error) {
    console.warn(`vibeboard: could not hold the screen open: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
}

/** Pointer, key and wheel input in any page of the context touches `file` (throttled in the page). */
async function watchActivity(page, file) {
  const context = page.context();
  await context.exposeBinding("__vibeboardActive", () => {
    writeFile(file, new Date().toISOString()).catch(() => {});
  });
  const listen = (every) => {
    let last = 0;
    const ping = () => {
      const at = Date.now();
      if (at - last < every) return;
      last = at;
      window.__vibeboardActive?.();
    };
    for (const type of ["pointerdown", "pointermove", "keydown", "wheel"]) addEventListener(type, ping, { capture: true, passive: true });
  };
  await context.addInitScript(listen, ACTIVITY_EVERY_MS);
  for (const p of context.pages()) await p.evaluate(listen, ACTIVITY_EVERY_MS).catch(() => {});
}

/** Playwright's aria snapshot for agents ("ai" mode where the version has it); null when it has none. */
async function ariaOf(page) {
  try {
    if (typeof page.ariaSnapshot === "function") return await page.ariaSnapshot({ mode: "ai", timeout: 5000 });
    return await page.locator("body").ariaSnapshot({ timeout: 5000 });
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ components and sources (Node side)

/** Code under these is a library's, not the app's: dependencies and Vite's pre-bundled copies of them. */
const LIB_PATH = /(?:^|\/)(?:node_modules|\.vite\/deps(?:_temp_[^/]*)?)\//;
/**
 * Bundled output: a chunk mixes many files, so a position in it names none of them. Next's chunks (served
 * and on disk, Turbopack's and webpack's) and Vite's built files (hashed names under /assets/; a dev
 * server's own assets/ folder holds sources).
 */
const CHUNK_PATH = /^\/(?:_next\/static\/|assets\/(?:[^/]*\/)*[^/]+[-.](?=[a-z_-]*[A-Z0-9])[A-Za-z0-9_-]{8}\.m?js$)/;
const NEXT_BUILD = /(?:^|\/)\.next\/(?:server|static)\//;
/** Turbopack's chunks of dependencies ("node_modules_<package>_<hash>._.js"): library code, not worth fetching. */
const LIB_CHUNK = /\/node_modules_[^/]*\.js$/;
/** Mapping React 19 frames back: at most this long per map, over at most this many modules. */
const MAP_BUDGET_MS = 1500;
const MAX_MAP_URLS = 150;
const MAX_MAP_BYTES = 8 * 1024 * 1024;
const MAX_MODULE_BYTES = 2 * MAX_MAP_BYTES;
const MAX_CACHED_MAPS = 400;
const MAX_MAP_WARNINGS = 10;
const MAX_CHAIN = 200;

/**
 * A frame's or a source map's URL as a path: "src/x.tsx" for what a dev server serves from its root,
 * absolute for `/@fs/` and `file:` URLs (repoSource makes both repo-relative), webpack's
 * `webpack-internal:///(layer)/./p` and `webpack://<name>/./p` as "p", React's replayed server frames
 * (`rsc://React/<env>/…`, `about://React/<env>/…`) as the URL inside, Turbopack's `[project]/p` as "p".
 * Queries (`?t=…`, `?3`) are dropped. Null for bundled chunks and anything else that names no file.
 */
export function sourcePath(url) {
  if (typeof url !== "string") return null;
  let s = url.trim().replace(/^(?:rsc|about):\/\/React\/[^/]*\//i, "").replace(/^turbopack:\/\/\//i, "");
  const webpack = /^webpack-internal:\/\/\/(?:\([^)]*\)\/)?(.*)$/i.exec(s) ?? /^webpack:\/\/[^/]*\/(?:\([^)]*\)\/)?(.*)$/i.exec(s);
  if (webpack) s = webpack[1];
  else if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z]:[\\/]/i.test(s)) {
    let u;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    let path;
    try {
      path = decodeURIComponent(u.pathname);
    } catch {
      path = u.pathname;
    }
    if (u.protocol === "file:") return path && !NEXT_BUILD.test(path) ? path : null;
    if (!/^https?:$/.test(u.protocol) || CHUNK_PATH.test(path) || /^\/@(?:id|vite)\//.test(path)) return null;
    // Vite serves files outside its root as /@fs/<absolute path>.
    s = path.startsWith("/@fs/") ? path.slice("/@fs".length) : path.replace(/^\/+/, "");
    return s && !NEXT_BUILD.test(s) ? s : null;
  }
  s = s.replace(/[?#].*$/, "").replace(/^\[project\]\//, "").replace(/^\.\//, "");
  return s && !NEXT_BUILD.test(s) ? s : null;
}

/** Map position → original position tables of the dev server's modules, per module URL, for this run (null: it has none). */
const sourceMaps = new Map();
const timedOut = new Set();
const mapWarnings = new Set();

function warnMap(url, why) {
  if (mapWarnings.has(url) || mapWarnings.size >= MAX_MAP_WARNINGS) return;
  mapWarnings.add(url);
  console.warn(`vibeboard: no source map for ${url}: ${why}`);
}

/**
 * The raw walk as stored: React 19 frames mapped back through the dev server's source maps, every site
 * a path with its line ("src/x.tsx:12:5"), each instance's `at`, `usedAt`, `lib` and `approx` chosen, and
 * each element's source falling back up its owner chain to the app code that rendered the library
 * component it is in. Never throws: a frame it cannot map keeps its generated position (`approx`).
 */
async function resolveSources(page, raw) {
  const rows = Array.isArray(raw.components) ? raw.components : null;
  const frames = [];
  for (const row of rows ?? []) {
    if (Array.isArray(row.use)) frames.push(...row.use);
    if (row.own) frames.push(row.own);
  }
  for (const el of raw.elements) if (Array.isArray(el.site)) frames.push(...el.site);
  if (frames.length) await mapFrames(page, frames);

  const sites = (rows ?? []).map((row) => {
    const uses = (Array.isArray(row.use) ? row.use : []).map(siteOf).filter(Boolean);
    const app = uses.find((s) => !s.lib) ?? null;
    return { app, usedAt: app ?? uses[0] ?? null, at: siteOf(row.own) };
  });
  const elements = raw.elements.map(({ site, ...el }) => {
    if (el.source || (!Array.isArray(site) && typeof el.c !== "number")) return el;
    let found = (Array.isArray(site) ? site : []).map(siteOf).find((s) => s && !s.lib) ?? null;
    for (let k = el.c, hops = 0; !found && typeof k === "number" && rows?.[k] && hops < MAX_CHAIN; k = rows[k].owner, hops++) found = sites[k].app;
    return { ...el, source: found ? `${found.path}:${found.line}` : null };
  });
  if (!rows) return { ...raw, elements };
  const components = rows.map((row, i) => {
    const { at, usedAt } = sites[i];
    const out = { name: row.name, owner: row.owner, parent: row.parent, at: siteText(at), usedAt: siteText(usedAt) };
    if (at ? at.lib : libFrame(row.own)) out.lib = true;
    if (row.env) out.env = row.env;
    if (at?.approx || usedAt?.approx) out.approx = true;
    out.box = row.box ?? null;
    return out;
  });
  return { ...raw, elements, components };
}

/** A walk frame ({fn, url, line, col, x: exact}, `m` once mapped) as a site: path, position, library or not, approximate or not. */
function siteOf(frame) {
  if (!frame || typeof frame.url !== "string") return null;
  const to = frame.m ?? frame;
  const path = sourcePath(to.url);
  if (!path) return null;
  return { path, line: to.line, col: to.col ?? null, lib: LIB_PATH.test(path) || LIB_PATH.test(frame.url), approx: !frame.x && !frame.m };
}

const siteText = (site) => (site ? `${site.path}:${site.line}${site.col ? `:${site.col}` : ""}` : null);
/** A frame in library code by its URL alone: a dependency chunk names no file but is still the library's. */
const libFrame = (frame) => typeof frame?.url === "string" && libUrl(frame.url.split(/[?#]/, 1)[0]);

/**
 * Generated positions back to original ones: each distinct module URL of the frames on the app's origin
 * (not dependencies, not the page's own document) is fetched from here with the page's cookies
 * (page.request: never through the page's scripts, service worker or console, so the app and its test
 * see nothing of it), its source map read (inline, a .map URL or the SourceMap header) and decoded,
 * cached for the run. At most MAX_MAP_URLS modules and MAP_BUDGET_MS; sets `frame.m = {url, line, col}`
 * where it finds one. Never throws.
 */
async function mapFrames(page, frames) {
  const started = Date.now();
  try {
    let origin = null;
    let self = null;
    try {
      const u = new URL(page.url());
      if (/^https?:$/.test(u.protocol)) [origin, self] = [u.origin, u.href.split("#")[0]];
    } catch {}
    const request = page.request ?? page.context?.().request;
    if (!origin || typeof request?.get !== "function") return;
    const wanted = new Set();
    for (const f of frames) {
      if (f.x || typeof f.url !== "string" || wanted.has(f.url)) continue;
      try {
        const u = new URL(f.url);
        if (u.origin === origin && !libUrl(u.pathname) && f.url.split("#")[0] !== self) wanted.add(f.url);
      } catch {}
    }
    const todo = [...wanted].filter((url) => !sourceMaps.has(url)).slice(0, MAX_MAP_URLS);
    if (todo.length) {
      const deadline = started + MAP_BUDGET_MS - 100;
      const got = new Map();
      let timer = null;
      const late = new Promise((resolve) => {
        timer = setTimeout(resolve, MAP_BUDGET_MS + 250);
        timer.unref?.();
      });
      await Promise.race([Promise.all(todo.map(async (url) => got.set(url, await fetchSourceMap(request, url, origin, deadline)))), late]);
      clearTimeout(timer);
      for (const url of todo) {
        const one = got.get(url);
        if (!one) continue;
        if (one.error) warnMap(url, one.error);
        // A module that timed out is tried once more (the next capture), then taken as having none.
        if (one.error === "timeout" && !timedOut.has(url)) {
          timedOut.add(url);
          continue;
        }
        if (sourceMaps.size >= MAX_CACHED_MAPS) sourceMaps.delete(sourceMaps.keys().next().value);
        sourceMaps.set(url, one.map);
      }
    }
    for (const f of frames) {
      const map = sourceMaps.get(f.url);
      const hit = map ? originalPosition(map, f.line, f.col) : null;
      if (hit) f.m = hit;
    }
  } catch (error) {
    warnMap("this page", firstLine(error));
  }
}

/** Library code by its URL path: under node_modules or Vite's deps, or one of Turbopack's dependency chunks. */
const libUrl = (path) => LIB_PATH.test(path) || LIB_CHUNK.test(path);

/**
 * One module's source map, fetched with `request` (the page's APIRequestContext) and read: `{map}` (null
 * when it has none) or `{map: null, error}` ("timeout" past `deadline`). Redirects are not followed and the
 * map must be on `origin`. Never throws.
 */
async function fetchSourceMap(request, url, origin, deadline) {
  const get = async (href, max) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("timeout");
    const res = await request.get(href, { timeout: left, maxRedirects: 0, failOnStatusCode: false });
    try {
      if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
      const headers = res.headers();
      if (Number(headers["content-length"]) > max) throw new Error("it is too large");
      const body = await res.body();
      if (body.length > max) throw new Error("it is too large");
      return { text: body.toString("utf8"), headers };
    } finally {
      if (typeof res.dispose === "function") await res.dispose().catch(() => {});
    }
  };
  try {
    const { text: code, headers } = await get(url, MAX_MODULE_BYTES);
    let ref = headers.sourcemap || headers["x-sourcemap"] || null;
    if (!ref) {
      const at = code.lastIndexOf("sourceMappingURL=");
      if (at < 0 || !/\/[/*][#@]\s*$/.test(code.slice(Math.max(0, at - 8), at))) return { map: null };
      ref = /^sourceMappingURL=([^\s'"*]+)/.exec(code.slice(at))?.[1] ?? null;
    }
    if (!ref) return { map: null };
    let text;
    let base = url;
    if (ref.startsWith("data:")) {
      if (ref.length > MAX_MAP_BYTES) return { map: null, error: "it is too large" };
      text = dataText(ref);
    } else {
      const mapUrl = new URL(ref, url);
      if (mapUrl.origin !== origin) return { map: null, error: "it is on another origin" };
      text = (await get(mapUrl.href, MAX_MAP_BYTES)).text;
      base = mapUrl.href;
    }
    const map = text ? parseSourceMap(text, base) : null;
    return map ? { map } : { map: null, error: "it is not a source map this can read" };
  } catch (error) {
    const late = Date.now() >= deadline || error?.name === "TimeoutError" || firstLine(error) === "timeout";
    return { map: null, error: late ? "timeout" : firstLine(error) };
  }
}

function dataText(url) {
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  try {
    const body = url.slice(comma + 1);
    return /;base64$/i.test(url.slice(0, comma)) ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body);
  } catch {
    return null;
  }
}

/**
 * A source map (v3 JSON text) as lookup tables: per generated line its segments [column, source,
 * line, column] (0-based), and each source as a URL resolved against `base` (the map's URL, the
 * module's for inline maps) and the map's sourceRoot. An index map (Turbopack's chunks: `sections`,
 * each a map from an offset on) as its sections, in order. Null when it is not one.
 */
export function parseSourceMap(text, base) {
  let json;
  try {
    json = JSON.parse(String(text).replace(/^\)\]\}'[^\n]*\n/, ""));
  } catch {
    return null;
  }
  if (json && typeof json === "object" && Array.isArray(json.sections)) {
    const sections = [];
    for (const s of json.sections) {
      const line = s?.offset?.line;
      const col = s?.offset?.column;
      if (!Number.isInteger(line) || !Number.isInteger(col) || line < 0 || col < 0) continue;
      // A section's map is a plain one (never another index map, nor a `url` to fetch).
      const map = s.map && typeof s.map === "object" && !Array.isArray(s.map.sections) ? plainMap(s.map, base) : null;
      if (map) sections.push({ line, col, map });
    }
    sections.sort((a, b) => a.line - b.line || a.col - b.col);
    return sections.length ? { sections } : null;
  }
  return plainMap(json, base);
}

function plainMap(json, base) {
  if (!json || typeof json !== "object" || typeof json.mappings !== "string" || !Array.isArray(json.sources)) return null;
  const lines = decodeMappings(json.mappings);
  if (!lines) return null;
  const root = typeof json.sourceRoot === "string" && json.sourceRoot ? json.sourceRoot.replace(/\/?$/, "/") : "";
  return { lines, sources: json.sources.map((s) => mapSourceUrl(s, root, base)) };
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function mapSourceUrl(source, root, base) {
  if (typeof source !== "string" || !source) return null;
  if (SCHEME.test(source)) return source;
  const joined = root + source;
  if (SCHEME.test(joined)) return joined;
  // An absolute file system path (older Vite, some plugins), not a path on the server.
  if (isAbsolute(joined) && existsSync(joined)) return pathToFileURL(joined).href;
  try {
    return new URL(joined, base).href;
  } catch {
    return null;
  }
}

const BASE64 = new Int8Array(128).fill(-1);
for (const [i, ch] of [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].entries()) BASE64[ch.charCodeAt(0)] = i;

/** The `mappings` of a source map: Base64 VLQ, `;` between generated lines, `,` between segments. Null for junk. */
function decodeMappings(mappings) {
  const lines = [[]];
  let column = 0;
  let source = 0;
  let line = 0;
  let sourceColumn = 0;
  let fields = [];
  let value = 0;
  let shift = 0;
  const flush = () => {
    if (!fields.length) return;
    column += fields[0];
    if (fields.length >= 4) {
      source += fields[1];
      line += fields[2];
      sourceColumn += fields[3];
      lines[lines.length - 1].push([column, source, line, sourceColumn]);
    }
    fields = [];
  };
  for (let i = 0; i < mappings.length; i++) {
    const ch = mappings.charCodeAt(i);
    if (ch === 59 || ch === 44) {
      if (shift) return null;
      flush();
      if (ch === 59) {
        lines.push([]);
        column = 0;
      }
      continue;
    }
    const digit = ch < 128 ? BASE64[ch] : -1;
    if (digit < 0) return null;
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) {
      shift += 5;
      if (shift > 50) return null;
      continue;
    }
    fields.push(value % 2 ? -Math.floor(value / 2) : value / 2);
    value = 0;
    shift = 0;
  }
  if (shift) return null;
  flush();
  return lines;
}

/** Where a generated position (1-based line and column, as stack frames give them) came from: {url, line, col}, 1-based; null when unmapped. */
export function originalPosition(map, line, col) {
  if (map.sections) {
    // The last section that starts at or before the position, its offset taken off.
    const l = line - 1;
    const c = Math.max(0, (col ?? 1) - 1);
    let hit = null;
    for (const s of map.sections) {
      if (s.line > l || (s.line === l && s.col > c)) break;
      hit = s;
    }
    return hit ? originalPosition(hit.map, l - hit.line + 1, (l === hit.line ? c - hit.col : c) + 1) : null;
  }
  const segments = map.lines[line - 1];
  if (!segments?.length) return null;
  const at = Math.max(0, (col ?? 1) - 1);
  let hit = null;
  for (const s of segments) if (s[0] <= at && (!hit || s[0] >= hit[0])) hit = s;
  const url = hit ? map.sources[hit[1]] : null;
  return url ? { url, line: hit[2] + 1, col: hit[3] + 1 } : null;
}

// ------------------------------------------------------------------ privacy (Node side)

function secretValues(env) {
  const values = new Set();
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < MIN_SECRET_LENGTH || !SECRET_NAME.test(key)) continue;
    values.add(value);
    values.add(encodeURIComponent(value));
  }
  // Longest first, so a secret that contains another is masked whole.
  return [...values].sort((a, b) => b.length - a.length);
}

function maskPersonal(text) {
  return text.replace(EMAIL, MASK).replace(PHONE_LIKE, (match) => {
    const digits = match.replace(/\D/g, "").length;
    return digits >= 9 && digits <= 15 && !DATE_LIKE.test(match.trim()) ? MASK : match;
  });
}

/** Paths only: no origin, query or hash (they carry tokens and ids worth nothing on a board). */
function pathOnly(url) {
  if (typeof url !== "string" || !url) return "";
  return url.split(/[?#]/, 1)[0];
}

function sanitize(map, { secrets, production, cwd }) {
  const clean = (text) => {
    if (typeof text !== "string" || !text) return text ?? null;
    let out = text;
    for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(MASK);
    return production ? maskPersonal(out) : out;
  };
  const keepsText = (el) => KEEP_TEXT_ROLES.has(el.role ?? "") || /^h[1-6]$/.test(el.tag);
  const elements = map.elements.map(({ site, ...el }) => ({
    ...el,
    name: production && !keepsText(el) ? null : clean(el.name),
    text: production && !keepsText(el) ? null : clean(el.text),
    testId: clean(el.testId),
    selector: clean(el.selector),
    source: clean(repoSource(el.source, cwd)),
  }));
  const components = Array.isArray(map.components)
    ? map.components.map((c) => ({ ...c, name: clean(c.name) ?? "Anonymous", at: clean(repoSource(c.at, cwd)), usedAt: clean(repoSource(c.usedAt, cwd)) }))
    : undefined;
  return {
    v: 2,
    url: clean(pathOnly(map.url)) || "/",
    title: clean(map.title) ?? "",
    viewport: map.viewport,
    page: map.page,
    dpr: map.dpr,
    elements,
    styles: map.styles,
    links: [...new Set(map.links.map((l) => clean(pathOnly(l))).filter(Boolean))],
    aria: typeof map.aria === "string" ? clean(cleanAria(map.aria, production)) : null,
    scrollers: (map.scrollers ?? []).map((s) => ({ ...s, selector: clean(s.selector) })),
    hidden: map.hidden ? { count: map.hidden.count, selectors: map.hidden.selectors.map(clean) } : null,
    cut: map.cut ?? null,
    fold: map.fold ?? null,
    react: map.react ?? null,
    components,
  };
}

/** Folders a dev server may serve from (the checkout, `web/`, `apps/web/`…): two levels, no dependencies. */
let roots = null;
function servedRoots(cwd) {
  if (roots) return roots;
  roots = [cwd];
  const children = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules")
        .map((d) => join(dir, d.name));
    } catch {
      return [];
    }
  };
  for (const dir of children(cwd)) roots.push(dir, ...children(dir));
  roots = roots.slice(0, 300);
  return roots;
}

const repoFiles = new Map();
/**
 * Sources as repo-relative paths ("web/src/app/page.tsx:12"): absolute paths under the checkout, and
 * dev-server paths ("src/app/page.tsx") found under the folder the server serves. Else as given.
 */
function repoSource(source, cwd) {
  if (typeof source !== "string" || !source) return null;
  const m = /^(.*?)(:\d+(?::\d+)?)?$/.exec(source);
  const file = m?.[1] ?? source;
  const line = m?.[2] ?? "";
  if (!file) return null;
  if (isAbsolute(file)) {
    const rel = relative(cwd, file);
    return rel && !rel.startsWith("..") ? `${rel}${line}` : source;
  }
  if (!repoFiles.has(file)) {
    const root = servedRoots(cwd).find((dir) => existsSync(join(dir, file)));
    repoFiles.set(file, root ? relative(cwd, join(root, file)) : file);
  }
  return `${repoFiles.get(file)}${line}`;
}

function unquote(value) {
  if (!value.startsWith('"')) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value.slice(1, -1);
  }
}

/**
 * The aria snapshot without what must not be stored: field values (Playwright prints them, passwords
 * too), refs that point at a page that is gone, link queries; with production data also every text
 * that is not on an interactive element or a heading.
 */
export function cleanAria(aria, production) {
  const out = [];
  // Lines deeper than this are dropped whole (a block value, a field's value).
  let skipDeeperThan = -1;
  // Inside a field: only its properties (placeholder) stay, and a combobox's options; its value never.
  let field = null;
  for (const line of aria.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (skipDeeperThan >= 0) {
      if (indent > skipDeeperThan || !line.trim()) continue;
      skipDeeperThan = -1;
    }
    if (field && indent <= field.indent) field = null;
    if (field && !/^\s*- \//.test(line) && !(field.options && /^\s*- (?:option|listbox|group)\b/.test(line))) {
      skipDeeperThan = indent;
      continue;
    }
    const prop = /^(\s*)- (\/[\w-]+):(.*)$/.exec(line);
    if (prop && prop[2] === "/url") {
      const path = pathOnly(unquote(prop[3].trim()));
      if (path) out.push(`${prop[1]}- /url: ${path}`);
      continue;
    }
    if (prop) {
      out.push(line);
      continue;
    }
    const m = /^(\s*)- ([a-z]+)((?: "(?:[^"\\]|\\.)*")?)((?: \[[^\]]*\])*)(?::(.*))?$/.exec(line);
    if (!m) {
      // Nothing it can tell is safe: with production data, left out.
      if (!production) out.push(line);
      continue;
    }
    const [, pad, role, quoted, attrs, rest] = m;
    const keep = !production || KEEP_TEXT_ROLES.has(role);
    const value = rest?.trim() ?? "";
    // "- text: …" is nothing but text.
    if (role === "text" && !keep) continue;
    const dropValue = VALUE_ROLES.has(role) || !keep;
    if (dropValue && /^[|>]/.test(value)) skipDeeperThan = indent;
    else if (VALUE_ROLES.has(role) && rest !== undefined && !value) field = { indent, options: role === "combobox" };
    const tail = rest === undefined ? "" : dropValue && value ? "" : `:${rest}`;
    out.push(`${pad}- ${role}${keep ? quoted : ""}${attrs.replace(/ \[ref=[^\]]*\]/g, "")}${tail}`);
  }
  const text = out.join("\n");
  return text.length > MAX_ARIA ? `${text.slice(0, MAX_ARIA)}\n… (truncated)` : text;
}

// ------------------------------------------------------------------ the DOM walk (runs in the page)

/**
 * Visible elements of the page as MapElements, most useful first when there are more than `max`:
 * interactive elements, headings, test ids, text, component roots, media, landmarks. Boxes are in the
 * screenshot's CSS px (document px for full-page shots), clipped by scrolling ancestors and cut at
 * `limitH`. Also the scroll containers that hold more than they show (not the main scroller capture()
 * unrolled). Elements matching `hide` are not in the picture, so not in the map; `pinned` walks only
 * ("only") or all but ("skip") the elements marked `attr` (the first screen's fixed elements, see shoot).
 * Self-contained: Playwright sends its source to the page.
 */
function walkDom({ max, fullPage, production, hide = null, pinned = "all", attr = "data-vibeboard-pinned", limitH = null }) {
  const SKIP = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "title", "base", "iframe", "object", "embed"]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem", "menuitemcheckbox",
    "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem",
  ]);
  const NAME_FROM_CONTENT = new Set(["button", "link", "heading", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem", "cell", "columnheader", "rowheader", "tooltip", "switch", "checkbox", "radio"]);
  const LANDMARKS = new Set(["nav", "main", "header", "footer", "aside", "section", "form", "dialog", "ul", "ol", "li", "table", "tr", "td", "th", "fieldset"]);
  const MEDIA = new Set(["img", "svg", "video", "canvas", "picture", "audio"]);
  const STYLE_PROPS = ["display", "color", "background-color", "font-family", "font-size", "font-weight", "line-height", "padding", "border", "border-radius", "box-shadow"];
  const STYLE_DEFAULTS = { "background-color": "rgba(0, 0, 0, 0)", "border-radius": "0px", padding: "0px", "box-shadow": "none", "line-height": "normal" };
  const MAX_VISITED = 25_000;

  const sx = fullPage ? window.scrollX : 0;
  const sy = fullPage ? window.scrollY : 0;
  const doc = document.documentElement;
  const pageW = fullPage ? Math.max(doc.scrollWidth, document.body?.scrollWidth ?? 0, window.innerWidth) : window.innerWidth;
  const fullH = fullPage ? Math.max(doc.scrollHeight, document.body?.scrollHeight ?? 0, window.innerHeight) : window.innerHeight;
  const pageH = limitH ? Math.min(fullH, limitH) : fullH;
  const viewportClip = { x: 0, y: 0, r: window.innerWidth, b: window.innerHeight };
  const mainScroller = window.__vibeboardCapture?.main ?? null;
  // With the root's overflow visible, body's overflow is the viewport's (body{overflow-x:hidden} reads as auto): the page, not a container.
  const rootStyle = getComputedStyle(doc);
  const notContainer = (el) => el === document.scrollingElement || (el === document.body && rootStyle.overflowX === "visible" && rootStyle.overflowY === "visible");
  let hideSel = null;
  try {
    if (hide) {
      document.documentElement.matches(hide);
      hideSel = hide;
    }
  } catch {}
  const MAX_SCROLLERS = 100;
  const scrollers = [];
  // Viewport coordinates throughout; shifted to the screenshot's at the end.
  const rootClip = fullPage ? { x: -sx, y: -sy, r: pageW - sx, b: pageH - sy } : viewportClip;

  const squash = (s, n = 80) => {
    const t = (s ?? "").replace(/\s+/g, " ").trim();
    return t ? (t.length > n ? `${t.slice(0, n - 1)}…` : t) : null;
  };
  const intersect = (a, b) => {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const r = Math.min(a.r, b.r);
    const bottom = Math.min(a.b, b.b);
    return r - x >= 1 && bottom - y >= 1 ? { x, y, r, b: bottom } : null;
  };

  function implicitRole(el) {
    const tag = el.localName;
    switch (tag) {
      case "a":
      case "area":
        return el.hasAttribute("href") ? "link" : null;
      case "button":
      case "summary":
        return "button";
      case "select":
        return el.multiple || el.size > 1 ? "listbox" : "combobox";
      case "textarea":
        return "textbox";
      case "img":
        return el.getAttribute("alt") === "" ? "presentation" : "img";
      case "nav":
        return "navigation";
      case "main":
        return "main";
      case "header":
        return "banner";
      case "footer":
        return "contentinfo";
      case "aside":
        return "complementary";
      case "form":
        return "form";
      case "dialog":
        return "dialog";
      case "ul":
      case "ol":
        return "list";
      case "li":
        return "listitem";
      case "table":
        return "table";
      case "tr":
        return "row";
      case "td":
        return "cell";
      case "th":
        return "columnheader";
      case "option":
        return "option";
      case "progress":
        return "progressbar";
      case "hr":
        return "separator";
      case "fieldset":
      case "details":
        return "group";
      case "input": {
        const type = (el.getAttribute("type") ?? "text").toLowerCase();
        if (type === "hidden") return null;
        if (["button", "submit", "reset", "image"].includes(type)) return "button";
        if (type === "checkbox" || type === "radio") return type;
        if (type === "range") return "slider";
        if (type === "number") return "spinbutton";
        if (type === "search") return "searchbox";
        return "textbox";
      }
      default:
        return /^h[1-6]$/.test(tag) ? "heading" : null;
    }
  }

  const textOf = (id) => squash(document.getElementById(id)?.textContent);

  /** The accessible name, roughly: labels and alt text, content for buttons and links. Never a field's value. */
  function accessibleName(el, role) {
    const label = squash(el.getAttribute("aria-label"));
    if (label) return label;
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const named = squash(by.split(/\s+/).map(textOf).filter(Boolean).join(" "));
      if (named) return named;
    }
    const tag = el.localName;
    if (tag === "input" || tag === "select" || tag === "textarea") {
      const type = (el.getAttribute("type") ?? "").toLowerCase();
      // A button input's value is its caption, not something typed.
      if (tag === "input" && ["button", "submit", "reset"].includes(type)) return squash(el.getAttribute("value")) ?? squash(type);
      return squash(el.labels?.[0]?.innerText) ?? squash(el.getAttribute("placeholder")) ?? squash(el.getAttribute("title"));
    }
    if (tag === "img" || tag === "area") return squash(el.getAttribute("alt")) ?? squash(el.getAttribute("title"));
    if (NAME_FROM_CONTENT.has(role) || /^h[1-6]$/.test(tag)) return squash(el.innerText) ?? squash(el.getAttribute("title"));
    return squash(el.getAttribute("title"));
  }

  /** The element's own text (its text nodes, not its children's); none for editable content. */
  function ownText(el) {
    if (el.localName === "textarea" || el.isContentEditable) return null;
    let text = "";
    for (const node of el.childNodes) if (node.nodeType === 3) text += node.nodeValue;
    return squash(text);
  }

  // ---------------------------------------------------------------- React

  let fiberKey = null;
  function fiberOf(el) {
    if (fiberKey && el[fiberKey]) return el[fiberKey];
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
    if (!key) return null;
    fiberKey = key;
    return el[key];
  }

  function componentName(type, depth = 0) {
    if (!type || depth > 5) return null;
    if (typeof type === "function") return type.displayName || type.name || null;
    if (typeof type === "object") {
      if (typeof type.displayName === "string") return type.displayName;
      if (type.render) return componentName(type.render, depth + 1);
      if (type.type) return componentName(type.type, depth + 1);
      // lazy(): the component it resolved to.
      const payload = type._payload;
      if (payload && typeof type._init === "function") {
        const value = payload._status === 1 ? payload._result : payload.status === "fulfilled" ? payload.value : null;
        return componentName(value?.default ?? value, depth + 1);
      }
    }
    return null;
  }

  /** A function, class, forwardRef, memo or lazy type: a component (host tags, fragments, providers and Suspense are not). */
  const isComponentType = (type) => typeof type === "function" || (!!type && typeof type === "object" && (typeof type.render === "function" || type.type !== undefined || typeof type._init === "function"));
  /** A fiber, as React tells one (React 19 server components are ReactComponentInfo objects: name, env, owner, debugStack). */
  const isFiber = (o) => typeof o.tag === "number" || (o.type !== undefined && typeof o.name !== "string");

  const MAX_HOPS = 200;
  const MAX_DEPTH = 400;
  const MAX_INSTANCES = 3000;
  const MAX_FRAMES = 8;
  const MAX_BOX_STEPS = 60;
  const BOTTOM_FRAME = /react[-_]stack[-_]bottom[-_]frame/;
  const JSX_FN = /(?:^|\.)(?:jsxDEV|jsxs?|jsxWithValidation\w*|createElement\w*|cloneElement)$/;
  const JSX_URL = /jsx-(?:dev-)?runtime|react_jsx|react-jsx/;
  const react = { fibers: false, dev: false, v18: false, v19: false };

  /** Legacy names: the components that rendered the element, innermost first: the owner chain in dev builds, the parent chain otherwise. */
  function componentsOf(fiber) {
    const names = [];
    const add = (name) => {
      if (name && names[names.length - 1] !== name) names.push(name);
    };
    if (fiber._debugOwner !== undefined) {
      for (let owner = fiber._debugOwner, hops = 0; owner && names.length < 8 && hops < MAX_HOPS; hops++) {
        add(isFiber(owner) ? componentName(owner.type) : typeof owner.name === "string" ? owner.name : null);
        owner = (isFiber(owner) ? owner._debugOwner : owner.owner) ?? null;
      }
    } else {
      for (let f = fiber.return, hops = 0; f && names.length < 3 && hops < 40; f = f.return, hops++) if (typeof f.type !== "string") add(componentName(f.type));
    }
    return names;
  }

  /** One stack line ("at Fn (url:1:2)", "at url:1:2", "Fn@url:1:2") as {fn, url, line, col}; null for native and eval frames. */
  function parseFrame(line) {
    let fn = null;
    let loc = null;
    let m = /^at\s+(.*?)\s+\((.*)\)$/.exec(line);
    if (m) [, fn, loc] = m;
    else if ((m = /^at\s+(.*)$/.exec(line))) loc = m[1];
    else if ((m = /^([^@]*)@(.*)$/.exec(line))) [, fn, loc] = m;
    else return null;
    const at = /^(.*):(\d+):(\d+)$/.exec(loc);
    if (!at || /^eval at |, <anonymous>|^<anonymous>$|^native$/.test(at[1])) return null;
    fn = fn ? fn.replace(/^(?:async|new)\s+/, "").replace(/\s+\[as [^\]]+\]$/, "") || null : null;
    return { fn, url: at[1], line: Number(at[2]), col: Number(at[3]) };
  }

  const stackFrames = new WeakMap();
  /**
   * The frames of a React 19 owner stack (an Error whose stack is read as React's formatOwnerStack reads
   * it): after the "react-stack-top-frame" line and the jsx() frames, up to React's bottom frame. Null
   * without any, and for UnknownOwner stacks (React stops tracking owner stacks after 10,000 elements).
   */
  function framesOf(error) {
    if (!error || (typeof error !== "object" && typeof error !== "function")) return null;
    if (stackFrames.has(error)) return stackFrames.get(error);
    let stack = null;
    const prepare = Error.prepareStackTrace;
    try {
      if (prepare !== undefined) Error.prepareStackTrace = undefined;
      stack = error.stack;
    } catch {
    } finally {
      if (prepare !== undefined) Error.prepareStackTrace = prepare;
    }
    let frames = [];
    for (const raw of typeof stack === "string" ? stack.split("\n") : []) {
      const line = raw.trim();
      if (!line || line.includes("react-stack-top-frame")) continue;
      if (BOTTOM_FRAME.test(line)) break;
      const frame = parseFrame(line);
      if (!frame) continue;
      if (/(?:^|\.)UnknownOwner$/.test(frame.fn ?? "")) {
        frames = [];
        break;
      }
      if (JSX_FN.test(frame.fn ?? "") || JSX_URL.test(frame.url)) continue;
      frames.push(frame);
      if (frames.length >= MAX_FRAMES) break;
    }
    const out = frames.length ? frames : null;
    stackFrames.set(error, out);
    return out;
  }

  /** Where a fiber's element (or a server component) was created: React 18's exact _debugSource, else React 19's owner stack. */
  function siteOf(o) {
    if (isFiber(o)) {
      const debug = o._debugSource;
      if (debug && typeof debug.fileName === "string" && debug.fileName) {
        react.v18 = true;
        return [{ fn: null, url: debug.fileName, line: Number(debug.lineNumber) || 1, col: Number(debug.columnNumber) || null, x: 1 }];
      }
      if (o._debugStack) {
        react.v19 = true;
        return framesOf(o._debugStack);
      }
      return null;
    }
    if (o.debugStack) return framesOf(o.debugStack);
    // A parsed server stack: [name, url, line, column, …] per call.
    if (Array.isArray(o.stack)) {
      const frames = o.stack.slice(0, MAX_FRAMES).flatMap((c) => (Array.isArray(c) && typeof c[1] === "string" && c[2] > 0 ? [{ fn: typeof c[0] === "string" && c[0] ? c[0] : null, url: c[1], line: c[2], col: c[3] > 0 ? c[3] : null }] : []));
      return frames.length ? frames : null;
    }
    return null;
  }

  /** The nearest enclosing component fiber: fiber.return, past host fibers, fragments, providers and Suspense. */
  function enclosing(fiber) {
    let f = fiber.return;
    for (let hops = 0; f && hops < MAX_HOPS; f = f.return, hops++) if (isComponentType(f.type)) return f;
    return null;
  }

  // The instance table: one row per component instance, a fiber and its alternate (React's other copy of
  // it, swapped on every render) being one instance. A row comes after its owner and its parent.
  const instances = [];
  const instanceIndex = new WeakMap();
  const inProgress = new WeakSet();
  // Ids that hold across the walks of one capture (shoot merges them by id): kept with the capture's state,
  // a fiber and its alternate sharing one. Outside a capture (captureMap) rows have none.
  const capture = window.__vibeboardCapture;
  const ids = capture ? (capture.ids ??= { next: 0, of: new WeakMap() }) : null;
  function idOf(o) {
    if (!ids) return null;
    let id = ids.of.get(o) ?? (o.alternate ? ids.of.get(o.alternate) : undefined);
    if (id === undefined) id = ids.next++;
    ids.of.set(o, id);
    if (o.alternate) ids.of.set(o.alternate, id);
    return id;
  }

  /** The row of a component instance (a fiber or a server component), inserted after its owner and parent; null when the table is full. */
  function instOf(o, depth = 0) {
    if (!o || typeof o !== "object") return null;
    const known = instanceIndex.get(o);
    if (known !== undefined) return known;
    if (instances.length >= MAX_INSTANCES || depth > MAX_DEPTH || inProgress.has(o)) return null;
    const fiber = isFiber(o);
    if (fiber ? !isComponentType(o.type) : typeof o.name !== "string") return null;
    inProgress.add(o);
    const owner = instOf((fiber ? o._debugOwner : o.owner) ?? null, depth + 1);
    const parent = fiber ? instOf(enclosing(o), depth + 1) : null;
    inProgress.delete(o);
    // Its alternate may have been reached on the way.
    const again = instanceIndex.get(o);
    if (again !== undefined) return again;
    if (instances.length >= MAX_INSTANCES) return null;
    const i = instances.length;
    const row = { id: idOf(o), name: (fiber ? componentName(o.type) : o.name) || "Anonymous", owner, parent, env: !fiber && typeof o.env === "string" ? o.env : null, use: siteOf(o), own: null, named: false, fiber: fiber ? o : null };
    instances.push(row);
    instanceIndex.set(o, i);
    if (fiber && o.alternate) instanceIndex.set(o.alternate, i);
    // Where it was created is in its owner's JSX.
    if (owner !== null) claim(owner, row.use);
    return i;
  }

  const sameFn = (fn, name) => !!fn && (fn === name || fn.endsWith(`.${name}`) || fn.startsWith(`${name}.`));
  /** Where an element the instance created was written: a frame of its own function (named after it), else the one React called. */
  function claim(i, frames) {
    const row = instances[i];
    if (!frames || row.named) return;
    const named = frames.find((f) => sameFn(f.fn, row.name));
    if (named) {
      row.own = named;
      row.named = true;
    } else if (!row.own) row.own = frames[frames.length - 1];
  }

  let boxSteps = 0;
  /** The union of an instance's first host descendants' boxes, document px; null when none shows. */
  function boxOf(fiber) {
    let x = Infinity;
    let y = Infinity;
    let r = -Infinity;
    let b = -Infinity;
    const todo = [fiber.child];
    for (let steps = 0; todo.length && steps < MAX_BOX_STEPS && boxSteps < 30_000; steps++, boxSteps++) {
      const f = todo.pop();
      if (!f) continue;
      if (f.sibling) todo.push(f.sibling);
      if (typeof f.type !== "string") {
        if (f.child) todo.push(f.child);
        continue;
      }
      const rect = f.stateNode?.getBoundingClientRect?.();
      if (!rect || rect.width < 1 || rect.height < 1) continue;
      x = Math.min(x, rect.left);
      y = Math.min(y, rect.top);
      r = Math.max(r, rect.right);
      b = Math.max(b, rect.bottom);
    }
    const seen = x < r ? intersect({ x, y, r, b }, rootClip) : null;
    return seen ? [Math.round(seen.x + sx), Math.round(seen.y + sy), Math.round(seen.r - seen.x), Math.round(seen.b - seen.y)] : null;
  }

  /** A build plugin's source attribute (LocatorJS, react-dev-inspector): exact, and wins over React's. */
  function attrSource(el) {
    const locator = el.getAttribute("data-locatorjs");
    if (locator) return locator;
    const inspector = el.getAttribute("data-inspector-relative-path");
    return inspector ? `${inspector}:${el.getAttribute("data-inspector-line") ?? 1}` : null;
  }

  /** The React part of an element: legacy names and, in dev builds, its creation site, innermost owner (c) and enclosing instance (p). */
  function reactOf(el, fiber) {
    const out = { component: [], source: attrSource(el) };
    if (!fiber) return out;
    react.fibers = true;
    out.component = componentsOf(fiber);
    if (fiber._debugOwner === undefined) return out;
    react.dev = true;
    out.site = siteOf(fiber);
    out.c = instOf(fiber._debugOwner);
    if (out.c !== null) claim(out.c, out.site);
    out.p = instOf(enclosing(fiber));
    return out;
  }

  // ---------------------------------------------------------------- styles

  const styleIndex = new Map();
  const styles = [];
  function styleOf(cs) {
    const style = {};
    for (const prop of STYLE_PROPS) {
      let value = cs.getPropertyValue(prop);
      if (!value || value === STYLE_DEFAULTS[prop] || (prop === "border" && /^0px none/.test(value))) continue;
      if (prop === "font-family") value = value.split(",")[0].replace(/["']/g, "").trim();
      style[prop] = value;
    }
    const key = JSON.stringify(style);
    let index = styleIndex.get(key);
    if (index === undefined) {
      index = styles.length;
      styles.push(style);
      styleIndex.set(key, index);
    }
    return index;
  }

  // ---------------------------------------------------------------- selectors

  const STABLE_ID = /^[A-Za-z][\w-]*$/;
  const quote = (s) => JSON.stringify(s);
  function cssPath(el) {
    const root = el.getRootNode();
    const parts = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.id && STABLE_ID.test(node.id) && !/\d{3,}/.test(node.id)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      const testId = node !== el ? node.getAttribute("data-testid") : null;
      if (testId) {
        parts.unshift(`[data-testid=${quote(testId)}]`);
        break;
      }
      let part = node.localName;
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.localName === node.localName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      if (node.localName === "body") break;
      // Short when it is already unique.
      if (parts.length < 6) {
        try {
          if (root.querySelectorAll(parts.join(" > ")).length === 1) break;
        } catch {}
      }
    }
    return parts.join(" > ");
  }

  // ---------------------------------------------------------------- walk

  const candidates = [];
  let visited = 0;

  function visit(el, clip, parent, inPinned) {
    if (visited++ > MAX_VISITED) return;
    const tag = el.localName;
    if (SKIP.has(tag)) return;
    if (hideSel && el.matches(hideSel)) return;
    const pinnedHere = inPinned || (pinned !== "all" && el.hasAttribute(attr));
    if (pinnedHere && pinned === "skip") return;
    const cs = getComputedStyle(el);
    if (cs.display === "none") return;
    // No box of its own, but its children have one.
    if (cs.display === "contents") {
      for (const child of el.children) visit(child, clip, parent, pinnedHere);
      return;
    }
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    const rect = el.getBoundingClientRect();
    const own = cs.position === "fixed" ? intersect({ x: rect.left, y: rect.top, r: rect.right, b: rect.bottom }, viewportClip) : intersect({ x: rect.left, y: rect.top, r: rect.right, b: rect.bottom }, clip);
    const recorded = pinned !== "only" || pinnedHere;
    if (own && recorded && el !== mainScroller && !notContainer(el) && scrollers.length < MAX_SCROLLERS) {
      const down = /^(auto|scroll|overlay)$/.test(cs.overflowY) ? el.scrollHeight - el.clientHeight - el.scrollTop : 0;
      const right = /^(auto|scroll|overlay)$/.test(cs.overflowX) ? el.scrollWidth - el.clientWidth - el.scrollLeft : 0;
      if (down > 1 || right > 1) {
        const testId = el.getAttribute("data-testid");
        scrollers.push({
          box: [Math.round(own.x + sx), Math.round(own.y + sy), Math.round(own.r - own.x), Math.round(own.b - own.y)],
          selector: testId ? `[data-testid=${quote(testId)}]` : cssPath(el),
          down: Math.max(0, Math.round(down)),
          right: Math.max(0, Math.round(right)),
        });
      }
    }
    let index = parent;
    if (own && recorded && cs.visibility !== "hidden") {
      const fiber = fiberOf(el);
      const role = el.getAttribute("role")?.split(/\s+/)[0] || implicitRole(el);
      const testId = el.getAttribute("data-testid") || null;
      const text = ownText(el);
      const heading = role === "heading";
      const interactive = INTERACTIVE_ROLES.has(role ?? "") || (el.hasAttribute("tabindex") && el.tabIndex >= 0) || (cs.cursor === "pointer" && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== "pointer"));
      const componentRoot = !!fiber?.return && typeof fiber.return.type !== "string" && componentName(fiber.return.type) !== null;
      const score = interactive ? 6 : heading ? 5 : testId ? 4 : text ? 3 : componentRoot ? 2 : MEDIA.has(tag) || LANDMARKS.has(tag) || el.hasAttribute("role") ? 1 : 0;
      const container = score === 0 && (cs.backgroundColor !== "rgba(0, 0, 0, 0)" || cs.borderTopStyle !== "none" || cs.boxShadow !== "none");
      if (score > 0 || container || tag === "body") {
        index = candidates.length;
        candidates.push({ el, cs, fiber, role, testId, text, parent, score, box: own });
      }
    }
    if (tag === "svg") return;
    const overflow = cs.overflowX !== "visible" || cs.overflowY !== "visible";
    const childClip = cs.position === "fixed" ? viewportClip : clip;
    const next = overflow ? intersect({ x: rect.left, y: rect.top, r: rect.right, b: rect.bottom }, childClip) : childClip;
    if (!next) return;
    for (const child of el.children) visit(child, next, index, pinnedHere);
    if (el.shadowRoot) for (const child of el.shadowRoot.children) visit(child, next, index, pinnedHere);
  }
  if (document.body) visit(document.body, rootClip, null, false);

  // Over the cap: the most useful elements win, kept in document order.
  let chosen = candidates.map((c, i) => i);
  if (chosen.length > max) chosen = chosen.sort((a, b) => candidates[b].score - candidates[a].score || a - b).slice(0, max).sort((a, b) => a - b);
  const indexOf = new Map(chosen.map((c, i) => [c, i]));
  const names = chosen.map((c) => accessibleName(candidates[c].el, candidates[c].role));
  const roleNameCount = new Map();
  chosen.forEach((c, i) => {
    const key = `${candidates[c].role}|${names[i]}`;
    roleNameCount.set(key, (roleNameCount.get(key) ?? 0) + 1);
  });

  const elements = chosen.map((c, i) => {
    const cand = candidates[c];
    let parent = cand.parent;
    while (parent !== null && !indexOf.has(parent)) parent = candidates[parent].parent;
    const name = names[i];
    const role = cand.role === "presentation" ? null : cand.role;
    // With production data only interactive elements and headings keep their names, in selectors too.
    const byName = role && name && !name.endsWith("…") && (!production || role === "heading" || INTERACTIVE_ROLES.has(role)) && roleNameCount.get(`${cand.role}|${name}`) === 1;
    const selector = cand.testId
      ? `getByTestId(${quote(cand.testId)})`
      : byName
        ? `getByRole(${quote(role)}, { name: ${quote(name)} })`
        : cssPath(cand.el);
    const { x, y, r, b } = cand.box;
    const { component, source, ...more } = reactOf(cand.el, cand.fiber);
    return {
      i,
      tag: cand.el.localName,
      role,
      name,
      text: cand.text,
      testId: cand.testId,
      selector,
      box: [Math.round(x + sx), Math.round(y + sy), Math.round(r - x), Math.round(b - y)],
      parent: parent === null ? null : indexOf.get(parent),
      component,
      source,
      style: styleOf(cand.cs),
      ...more,
    };
  });

  const links = new Set();
  for (const a of document.querySelectorAll("a[href]")) {
    if (links.size >= 500) break;
    try {
      const url = new URL(a.getAttribute("href"), location.href);
      if (url.origin === location.origin) links.add(url.pathname);
    } catch {}
  }

  return {
    // about:blank, file:… and data: pages have no app path.
    url: /^https?:$/.test(location.protocol) ? location.pathname : "/",
    title: document.title,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    page: { w: pageW, h: pageH },
    dpr: window.devicePixelRatio || 1,
    elements,
    styles,
    links: [...links],
    scrollers,
    react: react.fibers ? { dev: react.dev, version: react.v19 ? 19 : react.v18 ? 18 : null } : null,
    // Raw rows: creation sites as frames (`use`: where its owner created it, `own`: where it creates its
    // elements), resolved to paths by resolveSources once the page is done; `id` only for mergeWalks.
    ...(react.dev ? { components: instances.map(({ id, name, owner, parent, env, use, own, fiber }) => ({ id, name, owner, parent, env, use, own, box: fiber ? boxOf(fiber) : null })) } : {}),
  };
}
