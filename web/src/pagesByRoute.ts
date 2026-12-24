// The pages as separate chunks. The one the address asks for starts loading with the app itself; the rest are fetched
// once the browser is idle, so opening any of them later does not wait.
import { createElement, useEffect, useState, type ComponentType } from "react";
import { PageOnItsWay } from "./shell/PageBoundary";

const loaders: (() => Promise<unknown>)[] = [];

export type LoadedPage<P> = ComponentType<P> & { load: () => Promise<unknown> };

/**
 * A page whose code comes with `load`. (Not React.lazy: React holds back what replaces a Suspense fallback for up to
 * 300 ms, which was most of the time to the first screen.)
 */
function page<P extends object>(load: () => Promise<ComponentType<P>>): LoadedPage<P> {
  let ready: ComponentType<P> | null = null;
  let started: Promise<void> | null = null;
  // One load per page; a failed one (the web app was rebuilt) is tried again.
  const once = () =>
    (started ??= load().then(
      (c) => void (ready = c),
      (err: unknown) => {
        started = null;
        throw err;
      },
    ));
  loaders.push(once);
  function Page(props: P) {
    const [, drawn] = useState(0);
    const [error, setError] = useState<unknown>(null);
    useEffect(() => {
      let here = true;
      if (!ready) once().then(() => here && drawn(1), (err: unknown) => here && setError(err ?? new Error("The page's code did not load")));
      return () => void (here = false);
    }, []);
    // PageBoundary shows it.
    if (error) throw error;
    return ready ? createElement(ready, props) : createElement(PageOnItsWay);
  }
  return Object.assign(Page, { load: once });
}

export const HomePage = page(() => import("./pages/HomePage").then((m) => m.HomePage));
export const BoardPage = page(() => import("./board/BoardPage").then((m) => m.BoardPage));
export const RunsPage = page(() => import("./pages/RunsPage").then((m) => m.RunsPage));
export const InboxPage = page(() => import("./pages/InboxPage").then((m) => m.InboxPage));
export const TaskPage = page(() => import("./pages/TaskPage").then((m) => m.TaskPage));
export const SetupPage = page(() => import("./setup/SetupPage").then((m) => m.SetupPage));
export const TablesPage = page(() => import("./pages/TablesPage").then((m) => m.TablesPage));
export const SettingsPage = page(() => import("./pages/SettingsPage").then((m) => m.SettingsPage));
export const AddProjectPage = page(() => import("./pages/AddProjectPage").then((m) => m.AddProjectPage));
export const GuestMinePage = page(() => import("./pages/GuestMinePage").then((m) => m.GuestMinePage));
// The design editor is large (canvas, panels, UI kit).
export const DesignPage = page(() => import("./design/DesignPage").then((m) => m.DesignPage));

/** Fetch the pages that are not here yet, one after the other, while the browser has nothing better to do. */
export function loadPagesWhenIdle(): void {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (conn?.saveData) return;
  const idle = window.requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 300));
  const next = (i: number): void => {
    if (i < loaders.length) idle(() => void loaders[i]().catch(() => undefined).then(() => next(i + 1)));
  };
  // Not while the page that is open still loads and draws.
  setTimeout(() => next(0), 1500);
}
