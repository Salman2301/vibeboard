// The router's Back (web/src/router.ts): navigate() keeps an index in history.state, and back(fallback) uses it, so it
// stays inside the app: it returns to the previous app page, and goes to the fallback on a fresh tab or a deep link.
import assert from "node:assert/strict";
import { test } from "node:test";

// A tiny browser: a history stack, a location, popstate. Installed before the router is imported (it reads the window).
interface Entry {
  state: unknown;
  url: URL;
}
const entries: Entry[] = [{ state: null, url: new URL("http://localhost/p/acme/tasks/1") }];
let at = 0;
const popstate: (() => void)[] = [];
const fakeWindow = {
  history: {
    get state() {
      return entries[at].state;
    },
    get length() {
      return entries.length;
    },
    pushState(state: unknown, _title: string, url: string) {
      entries.length = at + 1;
      entries.push({ state, url: new URL(url, entries[at].url) });
      at += 1;
    },
    replaceState(state: unknown, _title: string, url?: string) {
      entries[at] = { state, url: url ? new URL(url, entries[at].url) : entries[at].url };
    },
    back() {
      if (at > 0) {
        at -= 1;
        for (const l of popstate) l();
      }
    },
  },
  location: {
    get pathname() {
      return entries[at].url.pathname;
    },
    get search() {
      return entries[at].url.search;
    },
    get hash() {
      return entries[at].url.hash;
    },
    get href() {
      return entries[at].url.href;
    },
    get origin() {
      return entries[at].url.origin;
    },
    assign() {},
  },
  addEventListener(type: string, fn: () => void) {
    if (type === "popstate") popstate.push(fn);
  },
  removeEventListener() {},
};
Object.assign(globalThis, { window: fakeWindow });

// Loaded by a variable path: the root typecheck has no DOM, so it must not follow the import into the web app.
const routerPath = "../../../web/src/router.ts";
const { back, canGoBack, historyState, navigate } = (await import(routerPath)) as {
  back(fallback?: string): void;
  canGoBack(): boolean;
  historyState(): unknown;
  navigate(to: string, opts?: { replace?: boolean; state?: unknown }): void;
};
const here = () => fakeWindow.location.pathname + fakeWindow.location.search;

test("a fresh tab has nothing to go back to: back() uses the fallback and replaces the entry", () => {
  assert.equal(canGoBack(), false);
  const before = entries.length;
  back("/p/acme/board");
  assert.equal(here(), "/p/acme/board");
  assert.equal(entries.length, before, "the fallback replaces the entry instead of stacking one");
  assert.equal(canGoBack(), false);
});

test("navigate() counts the app's own entries, and back() returns to the previous one", () => {
  navigate("/p/acme/board?screen=a");
  navigate("/p/acme/threads/2");
  assert.equal(canGoBack(), true);
  back("/");
  assert.equal(here(), "/p/acme/board?screen=a");
  assert.equal(canGoBack(), true);
  back("/");
  assert.equal(here(), "/p/acme/board");
  assert.equal(canGoBack(), false);
  back("/p/acme/setup");
  assert.equal(here(), "/p/acme/setup", "no app page behind it: the fallback");
});

test("replace keeps the depth, and the state passed to navigate() reads back", () => {
  navigate("/p/acme/runs", { state: { from: "nav" } });
  assert.deepEqual(historyState(), { from: "nav" });
  navigate("/p/acme/mine", { replace: true });
  assert.equal(canGoBack(), true, "the replaced entry is still the second one");
  back("/");
  assert.equal(here(), "/p/acme/setup");
});
