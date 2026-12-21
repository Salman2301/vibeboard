// The app: boot (viewer → data → live events), then route to a page inside the shell.
import { lazy, Suspense, useEffect, useState } from "react";
import { BoardPage } from "./board/BoardPage";
import { AddProjectPage } from "./pages/AddProjectPage";
import { GuestMinePage } from "./pages/GuestMinePage";
import { HomePage } from "./pages/HomePage";
import { InboxPage } from "./pages/InboxPage";
import { RunsPage } from "./pages/RunsPage";
import { SettingsPage } from "./pages/SettingsPage";
import { TablesPage } from "./pages/TablesPage";
import { TaskPage } from "./pages/TaskPage";
import { navigate, paths, useRoute, type Route } from "./router";
import { SetupPage } from "./setup/SetupPage";
import { AppLayout } from "./shell/AppLayout";
import { Page } from "./shell/Page";
import { openUnlock } from "./shell/shellStore";
import { bootData, getState, loadViewer, startLive, useViewer } from "./state";
import { Button, EmptyState, LoadingState, LogoMark, Spinner } from "./ui";
import type { Viewer } from "../../src/shared/types";


// The design editor is large (canvas, panels, UI kit): it loads when its page is first opened.
const DesignPage = lazy(() => import("./design/DesignPage").then((m) => ({ default: m.DesignPage })));

const OWNER_ONLY: Route["name"][] = ["new", "tables", "runs", "projectRuns", "settings", "inbox", "setup"];

function RouteView({ route }: { route: Route }) {
  const viewer = useViewer();
  if (viewer?.role === "guest" && OWNER_ONLY.includes(route.name)) {
    return (
      <Page title="Owner only">
        <EmptyState size="page" icon="lock" title="This page is for the owner" actions={<Button variant="primary" icon="unlock" onClick={openUnlock}>Unlock owner mode</Button>}>
          You're viewing as a guest. Guests can see the board, comment, and follow their comments.
        </EmptyState>
      </Page>
    );
  }
  switch (route.name) {
    case "home":
      return <HomePage />;
    case "new":
      return <AddProjectPage />;
    case "board":
      return <BoardPage key={`${route.project}/${route.pageKind ?? "base"}/${route.page ?? ""}`} project={route.project} page={route.page} pageKind={route.pageKind} />;
    case "setup":
      return <SetupPage key={route.project} project={route.project} section={route.section} />;
    case "task":
      return <TaskPage key={`${route.project}/${route.number}`} project={route.project} number={route.number} />;
    case "projectRuns":
      return <RunsPage key={route.project} project={route.project} />;
    case "mine":
      return <GuestMinePage key={route.project} project={route.project} />;
    case "design":
      return (
        <Suspense fallback={<LoadingState size="page" label="Opening the canvas" />}>
          <DesignPage key={route.project} project={route.project} />
        </Suspense>
      );
    case "tables":
      return <TablesPage />;
    case "runs":
      return <RunsPage />;
    case "settings":
      return <SettingsPage section={route.section ?? undefined} />;
    case "inbox":
      return <InboxPage />;
    case "notFound":
      return <NotFound path={route.path} />;
  }
}

function NotFound({ path }: { path: string }) {
  return (
    <Page title="Not found">
      <EmptyState size="page" icon="compass" title="Nothing here" actions={<Button variant="primary" icon="home" onClick={() => (window.location.href = paths.home())}>Go home</Button>}>
        There is no page at <code>{path}</code>.
      </EmptyState>
    </Page>
  );
}

function isLocked(viewer: Viewer): boolean {
  return viewer.role === "guest" && viewer.guestId === null;
}

// A board link (a shared comment) opened before the guest link that lets this browser in: the guest
// link lands on the board, so remember the link and go back to it once someone can see it.
const RETURN_KEY = "vibeboard:return-to";
const RETURN_MAX_AGE_MS = 3600_000;

/** Remembers a locked board link; true when there was one. */
function rememberReturn(): boolean {
  const path = window.location.pathname + window.location.search;
  if (!path.startsWith("/p/")) return false;
  try {
    localStorage.setItem(RETURN_KEY, JSON.stringify({ path, at: Date.now() }));
  } catch {
    return false;
  }
  return true;
}

/** The remembered link (once), when recent. */
function takeReturn(): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(RETURN_KEY) ?? "null") as { path?: unknown; at?: unknown } | null;
    localStorage.removeItem(RETURN_KEY);
    if (!saved || typeof saved.path !== "string" || !saved.path.startsWith("/p/") || typeof saved.at !== "number") return null;
    return Date.now() - saved.at <= RETURN_MAX_AGE_MS ? saved.path : null;
  } catch {
    return null;
  }
}

function Locked({ deepLink }: { deepLink: boolean }) {
  return (
    <div className="splash" role="main">
      <LogoMark size={56} />
      <h1 className="splash__title">This vibeboard is private</h1>
      <p className="splash__body">
        {deepLink
          ? "Open the guest link you were sent, in this browser: it lets you in and brings you back to this link. The owner can unlock owner mode with the passcode."
          : "Open the guest link you were sent to see the projects shared with you. The owner can unlock owner mode with the passcode."}
      </p>
      <Button variant="primary" icon="unlock" onClick={openUnlock}>
        Unlock owner mode
      </Button>
    </div>
  );
}

function Splash({ error, onRetry }: { error?: string | null; onRetry?: () => void }) {
  return (
    <div className="splash" role={error ? "alert" : "status"}>
      <LogoMark size={56} />
      {error ? (
        <>
          <h1 className="splash__title">Can't reach the vibeboard daemon</h1>
          <p className="splash__body">{error}</p>
          <p className="splash__hint">
            Start it with <code>vibeboard serve</code>, then try again.
          </p>
          <Button variant="primary" icon="refresh" onClick={onRetry}>
            Try again
          </Button>
        </>
      ) : (
        <Spinner size={20} label="Loading vibeboard" />
      )}
    </div>
  );
}

export function App() {
  const route = useRoute();
  const viewer = useViewer();
  const [bootError, setBootError] = useState<string | null>(null);
  const [deepLink, setDeepLink] = useState(false);

  // No owner session and no guest link (e.g. a request that came through a tunnel): nothing to load.
  const locked = viewer !== null && isLocked(viewer);

  const boot = async () => {
    setBootError(null);
    const v = await loadViewer();
    if (!v) {
      setBootError(getState().loads.viewer?.error ?? "The daemon did not answer.");
      return;
    }
    if (isLocked(v)) {
      setDeepLink(rememberReturn());
      return;
    }
    const back = takeReturn();
    if (back) navigate(back, { replace: true });
    void bootData();
  };

  useEffect(() => {
    void boot();
  }, []);

  // Live events once someone may see something (the stream answers 401 to a locked viewer).
  const live = viewer !== null && !locked;
  useEffect(() => (live ? startLive() : undefined), [live]);

  if (!viewer) return <Splash error={bootError} onRetry={() => void boot()} />;
  if (locked)
    return (
      <AppLayout bare>
        <Locked deepLink={deepLink} />
      </AppLayout>
    );
  return (
    <AppLayout>
      <RouteView route={route} />
    </AppLayout>
  );
}
