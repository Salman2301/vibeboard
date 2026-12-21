// The app frame: project rail (desktop) or bottom tab bar (phone), the project nav on project routes
// (a column on desktop, a sheet on phones), the page, and the global overlays (command palette,
// shortcuts, owner unlock, new-page and memory dialogs, toasts). Registers global shortcuts.
import { useEffect, type CSSProperties, type ReactNode } from "react";
import { MemoryDialog } from "../board/MemoryDialog";
import { navigate, paths, routeProject, usePathname, useRoute } from "../router";
import { useViewer } from "../state";
import { Toaster, cx, setNavCollapseHandler, useIsPhone, useLayer, useMediaQuery, usePanelWidth } from "../ui";
import { CommandPalette } from "./CommandPalette";
import { OwnerUnlockDialog, ShortcutsDialog } from "./Dialogs";
import { NewPageDialog } from "./NewPageDialog";
import { EnvChip } from "../setup/EnvChip";
import { ProjectNav, ProjectNavSheet } from "./ProjectNav";
import { ProjectRail } from "./ProjectRail";
import { NAV_SHORTCUT, openPalette, openShortcuts, setMemoryOpen, setNavFloats, setNavOverlay, setNavPinned, setNavSheet, toggleActivity, toggleNav, togglePalette, useShell } from "./shellStore";
import { useShortcut } from "./shortcuts";
import { TabBar } from "./TabBar";

function GlobalShortcuts() {
  const route = useRoute();
  const slug = routeProject(route);
  const owner = useViewer()?.role === "owner";
  const phone = useIsPhone();
  const paletteOpen = useShell((s) => s.palette.open);
  useShortcut("mod+k", () => togglePalette(), { description: "Command palette", group: "General", allowInInput: true, allowInLayer: paletteOpen });
  useShortcut("mod+j", () => toggleActivity(), { description: "What is working", group: "General", enabled: !phone, allowInInput: true });
  useShortcut("/", () => openPalette(), { description: "Search", group: "General", hidden: true });
  useShortcut("?", () => openShortcuts(), { description: "Keyboard shortcuts", group: "General" });
  useShortcut(NAV_SHORTCUT, () => (phone ? setNavSheet(true) : toggleNav()), { description: "Show or hide the pages", group: "Navigation", enabled: !!slug, allowInInput: true });
  useShortcut("g h", () => navigate(paths.home()), { description: "Go to Home", group: "Navigation" });
  useShortcut("g b", () => slug && navigate(paths.board(slug)), { description: "Go to the board", group: "Navigation", enabled: !!slug });
  useShortcut("g i", () => navigate(paths.inbox()), { description: "Go to Inbox", group: "Navigation", enabled: owner });
  useShortcut("g t", () => navigate(paths.tables()), { description: "Go to Stations", group: "Navigation", enabled: owner });
  useShortcut("g r", () => navigate(slug ? paths.projectRuns(slug) : paths.runs()), { description: "Go to Runs", group: "Navigation", enabled: owner });
  useShortcut("g s", () => navigate(paths.settings()), { description: "Go to Settings", group: "Navigation", enabled: owner });
  useShortcut("g n", () => navigate(paths.newProject()), { description: "Add a project", group: "Navigation", enabled: owner });
  return null;
}

/** The project's owner dialogs, opened from the nav and the palette. */
function ProjectDialogs({ slug }: { slug: string }) {
  const memory = useShell((s) => s.memory);
  return (
    <>
      <NewPageDialog slug={slug} />
      <MemoryDialog slug={slug} open={memory} onClose={() => setMemoryOpen(false)} />
    </>
  );
}

/** Below this width the right panel floats over the canvas instead of shrinking it (`.app--narrow`). */
const NARROW_QUERY = "(max-width: 1099px)";

export function AppLayout({ children, bare }: { children: ReactNode; /** No rail / tab bar (e.g. full-screen flows). */ bare?: boolean }) {
  const phone = useIsPhone();
  const narrow = useMediaQuery(NARROW_QUERY);
  const route = useRoute();
  const slug = routeProject(route);
  const pathname = usePathname();
  // The design canvas takes the whole window, like a design tool: the nav floats over it even when pinned.
  const navFloats = route.name === "design";
  useEffect(() => setNavFloats(navFloats), [navFloats]);
  const owner = useViewer()?.role === "owner";
  const navPinned = useShell((s) => s.navPinned);
  const navOverlay = useShell((s) => s.navOverlay);
  const [panelW] = usePanelWidth("panel");
  const [navW] = usePanelWidth("nav");
  const navHere = !phone && !bare && !!slug;
  const column = navHere && navPinned && !navFloats;
  const floating = navHere && !column && navOverlay;
  // Dragging the nav's edge below its minimum unpins it.
  useEffect(() => {
    setNavCollapseHandler(() => setNavPinned(false));
    return () => setNavCollapseHandler(null);
  }, []);
  // A floating nav closes on Esc, on an outside click and when a page is chosen.
  useLayer(floating, { onEscape: () => setNavOverlay(false) });
  useEffect(() => setNavOverlay(false), [pathname]);
  const vars = { "--sidebar-w": `${panelW}px`, "--nav-w": `${navW}px` } as CSSProperties;
  return (
    <div className={cx("app", phone ? "app--phone" : "app--desktop", bare && "app--bare", column && "app--nav", narrow && "app--narrow")} style={vars}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      {!phone && !bare && <ProjectRail />}
      {column && slug && <ProjectNav key={`nav:${slug}`} slug={slug} headerExtra={<EnvChip project={slug} compact />} />}
      {floating && slug && (
        <>
          <div className="app__scrim" onPointerDown={() => setNavOverlay(false)} aria-hidden="true" />
          <ProjectNav key={`float:${slug}`} slug={slug} overlay headerExtra={<EnvChip project={slug} compact />} />
        </>
      )}
      <div className="app__main">{children}</div>
      {phone && !bare && <TabBar />}
      {phone && !bare && slug && <ProjectNavSheet key={`sheet:${slug}`} slug={slug} />}
      {!bare && slug && owner && <ProjectDialogs key={`dialogs:${slug}`} slug={slug} />}
      <GlobalShortcuts />
      <CommandPalette />
      <ShortcutsDialog />
      <OwnerUnlockDialog />
      <Toaster />
    </div>
  );
}
