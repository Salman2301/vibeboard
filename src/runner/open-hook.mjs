// "Open a screen to test it" for any shot() helper. The shot runtime holds the browser at the screen when the
// repo's helper calls it (e2e/vibeboard.ts does); an older or hand-written helper (t3viz.ts, a team's own) only
// takes a screenshot and attaches it as "<prefix>:<screen>", so the flow would run past the screen and close.
//
// The wrapper config imports this in open mode only and calls installOpenHook(<the repo config's directory>).
// Through public objects alone (the bundled internals change between Playwright versions):
//   - BrowserType.launch / launchPersistentContext / connect / connectOverCDP: each context's pages get their
//     prototype's screenshot() wrapped, once;
//   - screenshot() remembers its page, and wraps the running test's testInfo.attach (test.info()), once per test;
//   - attach("<anything>:<VIBEBOARD_OPEN_AT>") stores the attachment, then holds the page open through the
//     runtime's holdOpen, as the runtime itself does at that screen.
// A helper that calls the runtime takes no screenshot in open mode, so the screen is never held twice.
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DONE = Symbol.for("vibeboard.openHook");

export function installOpenHook(fromDir) {
  const openAt = process.env.VIBEBOARD_OPEN_AT;
  if (!openAt || globalThis[DONE]) return;
  let pw = null;
  for (const id of ["@playwright/test", "playwright/test"]) {
    try {
      pw = createRequire(join(fromDir, "noop.js"))(id);
      break;
    } catch {}
  }
  if (!pw?.chromium || typeof pw.test?.info !== "function") return;
  globalThis[DONE] = true;

  let lastPage = null;
  const wrappedInfos = new WeakSet();
  const pageProtos = new WeakSet();
  const browserProtos = new WeakSet();

  const holdAt = async (testInfo) => {
    if (!lastPage) return;
    const runtime = process.env.VIBEBOARD_SHOT_RUNTIME;
    if (!runtime) return;
    const { holdOpen } = await import(pathToFileURL(runtime).href);
    await holdOpen(lastPage, testInfo, process.env.VIBEBOARD_OPEN_DIR ?? testInfo.outputDir);
  };

  const wrapInfo = (testInfo) => {
    if (!testInfo || wrappedInfos.has(testInfo) || typeof testInfo.attach !== "function") return;
    wrappedInfos.add(testInfo);
    const attach = testInfo.attach.bind(testInfo);
    testInfo.attach = async (name, options) => {
      await attach(name, options);
      const at = typeof name === "string" ? name.indexOf(":") : -1;
      if (at > 0 && name.slice(at + 1) === openAt) await holdAt(testInfo);
    };
  };

  const hookPage = (page) => {
    const proto = page && Object.getPrototypeOf(page);
    if (!proto || pageProtos.has(proto) || typeof proto.screenshot !== "function") return;
    pageProtos.add(proto);
    const screenshot = proto.screenshot;
    proto.screenshot = async function (...args) {
      lastPage = this;
      try {
        wrapInfo(pw.test.info());
      } catch {
        // Outside a test (a global setup): nothing to hold.
      }
      return screenshot.apply(this, args);
    };
  };

  const hookContext = (context) => {
    if (!context || typeof context.on !== "function") return context;
    for (const page of context.pages?.() ?? []) hookPage(page);
    context.on("page", hookPage);
    return context;
  };

  const hookBrowser = (browser) => {
    const proto = browser && Object.getPrototypeOf(browser);
    if (proto && !browserProtos.has(proto) && typeof proto.newContext === "function") {
      browserProtos.add(proto);
      const newContext = proto.newContext;
      proto.newContext = async function (...args) {
        return hookContext(await newContext.apply(this, args));
      };
    }
    for (const context of browser?.contexts?.() ?? []) hookContext(context);
    return browser;
  };

  const browserType = Object.getPrototypeOf(pw.chromium);
  for (const method of ["launch", "connect", "connectOverCDP"]) {
    const original = browserType[method];
    if (typeof original !== "function") continue;
    browserType[method] = async function (...args) {
      return hookBrowser(await original.apply(this, args));
    };
  }
  const persistent = browserType.launchPersistentContext;
  if (typeof persistent === "function") {
    browserType.launchPersistentContext = async function (...args) {
      return hookContext(await persistent.apply(this, args));
    };
  }
}
