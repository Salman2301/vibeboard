// The board of a page: sections per app, lanes per flow (in role bands), screens with versions, tries
// and comments on a pan-and-zoom canvas.
// - base explore page (/p/:project, /p/:project/board): the main checkout's working board, with time
//   travel, the frontier lanes, the explore budget and Explore with T3;
// - another environment (/p/:project/explore/:page): the same structure, shots from that branch's code;
// - work page (/p/:project/work/:page): the screens a change touches, before → after (web/src/work).
// Query: ?screen&v&compare&ref&comment&task&panel&role&devices&device (see router.ts BoardQuery).
import "@xyflow/react/dist/base.css";
import "./board.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ReactFlowProvider, useReactFlow, type Viewport } from "@xyflow/react";
import type { AppInfo, BoardScreen, Comment, Flow, Id, Page, PageKind, PageRef, Platform, Run, Shot, Task } from "../../../src/shared/types";
import { api } from "../api";
import { navigate, paths, setQuery, useBoardQuery } from "../router";
import { PLATFORM_ICON, clearNavSections, navPageKey, setNavSections, type HiddenApps } from "../shell/navSections";
import { TopBar } from "../shell/TopBar";
import { useShortcut } from "../shell/shortcuts";
import { action, useAppStore, useBoard, useComments, useGit, usePageBoard, usePages, useProject, useRuns, useTasks, useViewer } from "../state";
import { Badge, Button, Count, EmptyState, ErrorState, Icon, IconButton, ResizeHandle, Sheet, Skeleton, Spinner, TASK_STATE, Tooltip, cx, hasOpenLayer, isEditableTarget, plural, toast, useActions, useEvent, useIsPhone, usePrefersReducedMotion, useSameObject, type IconName } from "../ui";
import { WorkEmpty, WorkTopBar, openScope } from "../work";
import {
  boardLocalKey,
  boardUi,
  boardUiKey,
  clearDraft,
  draftHasContent,
  patchDraft,
  initBoardUi,
  markArrive,
  setMode,
  setOnlyAffected,
  setCardRole,
  setRepin,
  setSectionInView,
  setSidebar,
  startDraft,
  toggleSection,
  useBoardUi,
} from "./boardStore";
import { Canvas, FloatingPanel, type Anchor } from "./Canvas";
import { CompareRefs } from "./CompareRefs";
import { Composer, dropDraft } from "./Composer";
import { FilesSidePanel, GitTreePanel } from "./GitPanels";
import { BoardContext, type BoardActions, type BoardCtx } from "./context";
import { LANES_X, PHONE_NODE_W, colOf, cropY, layoutBoard, sectionAt, type BoardNode } from "./layout";
import { DeviceFilter } from "./DeviceFilter";
import { boardDevices, formatDevices, isPrimaryOnly, parseDevices, screenOn, withDevice } from "./devices";
import { RoleMergeBanner, useRoleMerges } from "./RoleMerges";
import { OWN_ROLE, keyParam, roleOfKey, strayRoles } from "./variants";
import { BUSY_TASK_STATES, clamp, readLocal, screenIndex, taskOfWorkSlug, writeLocal } from "./model";
import { RoleFilter, boardBands } from "./roles";
import { ScreenMenuHost } from "./ScreenMenu";
import { BoardMenuHost, openBoardMenu } from "./BoardMenu";
import { BoardItemsHost, itemNodes, pasteData } from "./BoardItems";
import { DesignPanel } from "./DesignPanel";
import { AnnotateLayer, annotateEscape, annotationNodes, isAnnotation } from "./Annotate";
import { share } from "../state/share";
import { patchItemLocally, useBoardItems, useDesignSystem } from "./itemsStore";
import { CommentsPanel } from "./Sidebar";
import { ThreadsPanel } from "./ThreadsPanel";
import { OnboardingStrip } from "../setup/OnboardingStrip";
import { ReviewOverlay } from "../task/ReviewOverlay";
import { StationStrip } from "../stations/Stations";
import { ViewMenu } from "./ViewMenu";
import { Thread } from "./Thread";
import { AskBar } from "./AskBar";
import { MemoryDialog } from "./MemoryDialog";
import { BranchButton, CaptureMenu, NewFlowDialog, TimeTravelBanner, TimeTravelButton, TimeTravelSheet, capturePage, envPage, useExplore } from "./TopControls";
import { VersionViewer } from "./VersionViewer";
import { CodeViewer } from "../code/CodeViewer";

/** page/pageKind: the route's page; null = the base explore page (whichever page that is). */
export function BoardPage({ project, page = null, pageKind = null }: { project: string; page?: string | null; pageKind?: PageKind | null }) {
  return (
    <ReactFlowProvider>
      <BoardInner slug={project} route={page && pageKind ? { kind: pageKind, slug: page } : null} />
    </ReactFlowProvider>
  );
}

type XY = { x: number; y: number };

/** The side panel's tabs (?panel=; comments is the default). */
type SidebarTab = "comments" | "tasks" | "files" | "git" | "design";

/** Phones: the sections as chips over the canvas (desktop lists them in the project nav, under the page). */
function SectionTabs({ sections, onJump }: { sections: { id: string; title: string; platform: Platform }[]; onJump: (id: string) => void }) {
  const inView = useBoardUi((s) => s.sectionInView);
  const hidden = useBoardUi((s) => s.hidden);
  if (sections.length < 2) return null;
  return (
    <nav className="section-tabs" aria-label="Jump to a section">
      {sections.map((s) => (
        <button key={s.id} type="button" className={cx("section-tabs__tab", inView === s.id && "is-active", hidden[s.id] && "is-hidden")} aria-current={inView === s.id ? "location" : undefined} onClick={() => onJump(s.id)} title={hidden[s.id] ? `${s.title} is hidden: show it` : `Jump to ${s.title}`}>
          <Icon name={PLATFORM_ICON[s.platform] ?? "monitor"} size={13} className="section-tabs__icon" />
          {s.title}
          {hidden[s.id] && <span className="section-tabs__hidden">hidden</span>}
        </button>
      ))}
    </nav>
  );
}

type SideTab = { id: SidebarTab; label: string; icon: IconName; count?: number | null; countTone?: "try" | "needs"; live?: boolean };

/** The side panel's tabs: icon and label from 400px wide, icons with tooltips below (a container query). */
function SideTabs({ items, value, onChange }: { items: SideTab[]; value: SidebarTab; onChange: (t: SidebarTab) => void }) {
  return (
    <div className="side-tabs" role="tablist" aria-label="Side panel">
      {items.map((t) => (
        <Tooltip key={t.id} label={t.label}>
          <button type="button" role="tab" aria-selected={t.id === value} aria-label={t.label} className={cx("side-tabs__tab", t.id === value && "is-selected")} onClick={() => onChange(t.id)}>
            <Icon name={t.icon} size={15} />
            <span className="side-tabs__label">{t.label}</span>
            {t.count != null && <Count n={t.count} tone={t.countTone ?? (t.live ? "agent" : "neutral")} />}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

const WORK_ICON = (page: Page): IconName => (page.pr ? "pull-request" : page.issue ? "flag" : "sparkle");

/** The top bar title: the page (the base page is its branch, "main"), and what to know about it. */
function PageTitle({ page, checkoutBranch }: { page: Page; checkoutBranch: string | null }) {
  const number = page.pr?.number ?? page.issue?.number ?? null;
  // The base page shows the main checkout's working tree: say so when that checkout is on another branch.
  const elsewhere = page.base && checkoutBranch && page.branch && checkoutBranch !== page.branch ? checkoutBranch : null;
  return (
    <span className="page-title">
      {page.kind === "work" && <Icon name={WORK_ICON(page)} size={14} className="page-title__icon" />}
      <span className="page-title__name">
        {number !== null && <span className="page-title__num">#{number}</span>}
        {page.title}
      </span>
      {page.kind === "explore" && !page.base && page.branch && page.branch !== page.title && <code className="page-title__branch">{page.branch}</code>}
      {/* Short: the branch button beside it already names the checkout's branch, and the nav says it too. */}
      {elsewhere && (
        <span className="page-title__sub" title={`This page shows the main checkout, which is on ${elsewhere} (not ${page.branch})`}>
          other branch
        </span>
      )}
      {page.production && (
        <Badge tone="needs" size="sm" title="Production: flows only sign in and look">
          PROD
        </Badge>
      )}
    </span>
  );
}

/** Another environment's page: whose code its shots are, and the way to (re)capture them. */
function EnvStrip({ page, uncaptured, stale, owner, onCapture }: { page: Page; uncaptured: boolean; stale: number; owner: boolean; onCapture: (fetch: boolean) => void }) {
  const branch = page.branch ?? page.title;
  let host: string | null = null;
  try {
    host = page.url ? new URL(page.url).host : null;
  } catch {
    host = null;
  }
  return (
    <div className={cx("page-strip", page.production && "page-strip--prod")} role="note">
      <Icon name="git-branch" size={14} />
      <span className="page-strip__text">
        {uncaptured && <b>Not captured on {branch} yet. </b>}
        <code>{branch}</code> code, run locally against your .env (not the deployed site)
        {page.production && <span className="page-strip__prod">: production data, flows only sign in and look</span>}
        {stale > 0 && !uncaptured && <span className="page-strip__stale"> · {plural(stale, "screen")} behind the tip of {branch}</span>}
      </span>
      {page.url && host && (
        <a className="page-strip__url" href={page.url} target="_blank" rel="noreferrer" title="The deployed site (for reference; captures don't use it)">
          {host}
          <Icon name="external" size={12} />
        </a>
      )}
      {owner && (
        <span className="page-strip__actions">
          <Button size="sm" variant={uncaptured ? "primary" : "secondary"} icon="refresh" onClick={() => onCapture(false)}>
            Capture {branch}
          </Button>
          <Button size="sm" variant="ghost" icon="git-branch" onClick={() => onCapture(true)} title={`git fetch origin ${branch}, then capture`}>
            Fetch & capture
          </Button>
        </span>
      )}
    </div>
  );
}

function BoardSkeleton() {
  return (
    <div className="board-skeleton" aria-busy="true" aria-label="Loading the board">
      <Skeleton width={260} height={34} radius={8} />
      <Skeleton width={180} height={14} radius={6} />
      {[0, 1].map((r) => (
        <div key={r} className="board-skeleton__lane">
          <div className="board-skeleton__head">
            <Skeleton width={180} height={22} radius={6} />
            <Skeleton width={120} height={14} radius={6} />
          </div>
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} width={190} height={400} radius={16} />
          ))}
        </div>
      ))}
    </div>
  );
}

function BoardInner({ slug, route }: { slug: string; route: { kind: PageKind; slug: string } | null }) {
  // Hidden sections, the viewport and the like are kept per page (the base page under the project slug).
  // Reset in a layout effect (not while rendering: the page we come from still listens to the store);
  // until then this page renders nothing, so it never paints the previous page's state.
  const uiKey = boardUiKey(slug, route);
  const uiReady = useBoardUi((s) => s.board === uiKey);
  useLayoutEffect(() => initBoardUi(uiKey), [uiKey]);
  const rf = useReactFlow();
  const q = useBoardQuery();
  const viewer = useViewer();
  const owner = viewer?.role === "owner";
  const canComment = !!viewer?.canComment;
  const phone = useIsPhone();
  const reduced = usePrefersReducedMotion();
  const dur = reduced ? 0 : 360;
  const project = useProject(slug);

  // Time travel and ref compare are the base page's: the main checkout's history.
  const compareRefs = !route && q.ref && q.compare && typeof q.compare === "string" && !/^\d+$/.test(q.compare) ? { a: q.ref, b: q.compare } : null;
  const refLens = !route && q.ref && !compareRefs ? q.ref : null;

  // The page's board. The base route waits for the page list to say which page is the base page.
  const pages = usePages(slug);
  const basePage = pages.data?.find((p) => p.kind === "explore" && p.base) ?? null;
  const pageRef: PageRef | null = route ?? (basePage ? { kind: "explore", slug: basePage.slug } : null);
  const pageRes = usePageBoard(slug, pageRef, refLens);
  // Pages unavailable (no page list or page board): the base route is the working board, as before pages.
  const fallback = !route && ((!pages.data && pages.status === "error") || (!!pages.data && !basePage) || (!pageRes.data && pageRes.status === "error"));
  const pageNow = fallback ? null : (pageRes.data?.page ?? null);
  // The working board: the fallback itself, or what the page leaves out (hidden apps, outside a work page's scope).
  const needWorking = fallback || (!!pageNow && (pageNow.kind === "work" || pageNow.hiddenApps.length > 0));
  const working = useBoard(needWorking ? slug : null, fallback ? refLens : null);
  const res = fallback ? working : pageRes;
  const board = res.data;
  // /work/task-N for a thread without a work page (explore, seed and setup threads never get one, and a page goes
  // away after cleanup): open the thread instead of "Couldn't load the page".
  const missingTask = route && !board && res.status === "error" && /^No page /.test(res.error ?? "") ? taskOfWorkSlug(route) : null;
  useEffect(() => {
    if (missingTask !== null) navigate(paths.task(slug, missingTask), { replace: true });
  }, [missingTask, slug]);
  const page: Page | null = board?.page ?? (fallback ? basePage : null);
  const isBase = !page || page.base;
  const work = page?.kind === "work" ? page : null;
  const env = envPage(page);
  const readOnly = !!refLens;

  const commentsRes = useComments(slug);
  const comments = useMemo(() => commentsRes.data ?? [], [commentsRes.data]);
  useTasks(slug);
  const allTasks = useAppStore((s) => s.tasks);
  const runs = useRuns(slug, { active: true });
  const git = useGit(slug);

  const hidden = useBoardUi((s) => s.hidden);
  const onlyAffected = useBoardUi((s) => s.onlyAffected);
  const filter = useBoardUi((s) => s.filter);
  const sidebarPref = useBoardUi((s) => s.sidebar);
  const draft = useBoardUi((s) => s.draft);
  const repin = useBoardUi((s) => s.repin);
  const mode = useBoardUi((s) => s.mode);
  const unfolded = useBoardUi((s) => s.unfolded);
  const cardRoles = useBoardUi((s) => s.roles);
  // Board items are project-wide like board notes: not on work pages (their layout is narrowed).
  const boardItems = useBoardItems(slug);
  // The design system's changed screens badge the base board's cards (owner; the Design tab loads it anywhere).
  const design = useDesignSystem(slug, owner && !readOnly && !!board && (!board.page || board.page.base));
  const designChanged = useMemo(() => new Set(design.data?.changes.screens ?? []), [design.data]);

  // ---------------------------------------------------------------- derived data

  const screens = useMemo(() => screenIndex(board ?? null), [board]);
  const offPage = useMemo(() => {
    const out = new Set<string>();
    const all = working.data;
    if (!all || !board || all === board) return out;
    for (const s of all.screens) {
      if (screens.has(s.id)) continue;
      out.add(s.id);
      for (const a of s.aliases) if (!screens.has(a)) out.add(a);
    }
    return out;
  }, [working.data, board, screens]);
  const bands = useMemo(() => (board ? boardBands(board) : null), [board]);
  // ?role= narrows an explore page to one role band (unknown roles show every band).
  const role = !work && q.role && bands?.used.some((b) => b.id === q.role) ? q.role : null;
  const apps = useMemo(() => new Map((board?.sections ?? []).map((s) => [s.app.id, s.app])), [board]);
  // ?devices= checks the devices the cards show (unknown ones are dropped; none = each app's primary device).
  const devices = useMemo(() => parseDevices(q.devices, boardDevices(apps.values())), [q.devices, apps]);
  // Saved positions and dragging belong to the board as it was before devices: each app's primary device only.
  const primaryOnly = isPrimaryOnly(apps.values(), devices);
  const flows = useMemo(() => {
    const m = new Map<string, Flow>();
    for (const sec of board?.sections ?? []) for (const l of sec.lanes) m.set(l.flow.id, l.flow);
    return m;
  }, [board]);
  const projectId = board?.project.id ?? project.data?.id ?? "";
  const tasksByNumber = useMemo(() => {
    const m = new Map<number, Task>();
    for (const t of Object.values(allTasks)) if (t.projectId === projectId) m.set(t.number, t);
    return m;
  }, [allTasks, projectId]);
  const runsByFlow = useMemo(() => {
    const m = new Map<string, Run>();
    // A warm-up's device held at a warm screen is not a capture of the lane.
    for (const r of runs.data ?? []) if (r.trigger !== "warm") for (const f of r.flowIds) if (!m.has(f) || r.status === "running") m.set(f, r);
    return m;
  }, [runs.data]);
  const selected = useMemo(() => (q.comment ? (comments.find((c) => c.number === q.comment) ?? null) : null), [comments, q.comment]);

  const { pins, openCounts, notes } = useMemo(() => {
    const pins = new Map<string, Comment[]>();
    const openCounts = new Map<string, number>();
    const notes: Comment[] = [];
    if (readOnly) return { pins, openCounts, notes };
    for (const c of comments) {
      const visible = c.approval !== "rejected" && (filter === "resolved" ? c.status === "resolved" : c.status === "open");
      const keep = visible || c.number === q.comment;
      if (c.screenId === null) {
        if (keep) notes.push(c);
        continue;
      }
      const s = screens.get(c.screenId);
      if (!s) continue;
      if (c.status === "open" && c.approval !== "rejected") openCounts.set(s.id, (openCounts.get(s.id) ?? 0) + 1);
      if (keep) pins.set(s.id, [...(pins.get(s.id) ?? []), c]);
    }
    return { pins, openCounts, notes };
  }, [comments, screens, filter, q.comment, readOnly]);

  const only = useMemo(() => {
    // The branch's affected screens are the main checkout's: the base page's.
    if (!onlyAffected || readOnly || !isBase) return null;
    const set = new Set(git.data?.branch?.affectedScreens ?? []);
    for (const s of board?.screens ?? []) if (s.badges.includes("stale")) set.add(s.id);
    return set;
  }, [onlyAffected, readOnly, isBase, git.data, board]);

  // Roles a card offers besides its ticked ones: those its pins (or the pin being written) are on. Keyed by the
  // draft's spot only: a draft changes with every keystroke.
  const draftKey = draft?.kind === "pin" && draft.screenId ? `${draft.screenId}\n${draft.device}` : "";
  const strays = useMemo(() => {
    const keys = new Map<string, (string | null)[]>();
    for (const [id, list] of pins) keys.set(id, list.map((c) => c.device));
    if (draftKey) {
      const [screenId, device] = draftKey.split("\n");
      const id = screens.get(screenId)?.id ?? screenId;
      keys.set(id, [...(keys.get(id) ?? []), device]);
    }
    const out = new Map<string, string[]>();
    for (const [id, list] of keys) {
      const roles = strayRoles(list, screens.get(id)?.variants);
      if (roles.length) out.set(id, roles);
    }
    return out;
  }, [screens, pins, draftKey]);

  // A card folded above the selected comment or the pin being written unfolds (keyed by the spots only: a
  // draft changes with every keystroke, and the layout must not).
  const selectedAt = selected?.screenId ? `${screens.get(selected.screenId)?.id ?? selected.screenId}\n${selected.device ?? ""}\n${selected.y}` : "";
  const draftAt = draft?.kind === "pin" && draft.screenId ? `${draft.screenId}\n${draft.device}\n${draft.y}` : "";
  const unfoldFor = useMemo(
    () =>
      [selectedAt, draftAt].filter(Boolean).map((at) => {
        const [screenId, device, y] = at.split("\n");
        return { screenId, device, y: Number(y) };
      }),
    [selectedAt, draftAt],
  );

  // Work pages: no board notes (they sit at the base board's spots), no saved positions (project-wide).
  const hiddenApps = page?.kind === "explore" ? page.hiddenApps : null;
  const layout = useMemo(
    () =>
      board
        ? layoutBoard(board, { hidden, only, notes: work ? [] : notes, role, drop: hiddenApps ?? undefined, frontier: isBase && !readOnly, saved: !work && primaryOnly, devices, open: unfolded, roles: cardRoles, strays, reveal: unfoldFor })
        : null,
    [board, hidden, only, notes, work, role, hiddenApps, isBase, readOnly, primaryOnly, devices, unfolded, cardRoles, strays, unfoldFor],
  );

  // Merge as role variants (owner, the base page): asked again only when the board's screens change.
  const screenIds = useMemo(() => (board?.screens ?? []).map((s) => s.id).join(","), [board]);
  const merges = useRoleMerges(slug, owner && !readOnly && !work && isBase, screenIds);

  // ---------------------------------------------------------------- nodes (with local drag overrides)

  const [nodes, setNodes] = useState<BoardNode[]>([]);
  const overrides = useRef<Record<string, XY>>({});
  useEffect(() => {
    if (!layout) return;
    setNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id, n]));
      return layout.nodes.map((n) => {
        const o = overrides.current[n.id];
        const p = prevById.get(n.id);
        let next = o ? ({ ...n, position: o } as BoardNode) : n;
        if (p?.measured) next = { ...next, measured: p.measured } as BoardNode;
        // A node that says the same as before stays the same object, so its card is not drawn again.
        return share(p, next);
      });
    });
  }, [layout]);

  // The note being written shows as a ghost sticky where the board was clicked.
  const draftNote = draft?.kind === "note" ? draft : null;
  const noItems = !!work || !!compareRefs;
  const shownNodes = useMemo<BoardNode[]>(() => {
    // Annotations (drawings and shapes) are board items drawn as their own nodes (Annotate.tsx).
    const base = noItems ? nodes : [...nodes, ...itemNodes(boardItems.filter((i) => !isAnnotation(i))), ...annotationNodes(boardItems)];
    if (!draftNote) return base;
    const ghost: Comment = {
      id: "draft", projectId: "", number: 0, screenId: null, shotId: null, device: null, x: draftNote.x, y: draftNote.y, target: null, text: draftNote.text, author: { kind: viewer?.role === "guest" ? "guest" : "owner", name: viewer?.name ?? "You" },
      approval: "approved", status: "open", annotations: [], attachments: [], replies: [], taskIds: [], createdAt: "", updatedAt: "", resolvedAt: null, resolvedBy: null,
    };
    return [...base, { id: "note:draft", type: "note", position: { x: draftNote.x, y: draftNote.y }, data: { comment: ghost, draft: true }, draggable: false, selectable: false, zIndex: 3, initialWidth: 220, initialHeight: 90 }];
  }, [nodes, draftNote, viewer, boardItems, noItems]);

  // ---------------------------------------------------------------- camera

  const canvasRef = useRef<HTMLDivElement>(null);
  const size = () => ({ w: canvasRef.current?.clientWidth ?? 1000, h: canvasRef.current?.clientHeight ?? 700 });
  const nodePos = (id: string): XY | null => rf.getNode(id)?.position ?? layout?.screens.get(id) ?? null;
  const pending = useRef<(() => boolean) | null>(null);

  /** Make a screen visible (unhide its section, stop narrowing). Returns true if it is laid out now. */
  const reveal = useCallback(
    (s: BoardScreen): boolean => {
      let changed = false;
      if (boardUi().hidden[s.app]) {
        toggleSection(s.app, false);
        changed = true;
      }
      if (boardUi().onlyAffected && only && !only.has(s.id)) {
        setOnlyAffected(false);
        changed = true;
      }
      return !changed && !!layout?.screens.has(s.id);
    },
    [layout, only],
  );

  const flyToScreenNow = (id: string, pulse: boolean): boolean => {
    const g = layout?.screens.get(id);
    const pos = nodePos(id);
    if (!g || !pos) return false;
    const { w, h } = size();
    const zoom = clamp(Math.min(w / (g.geo.width * 1.5), h / (g.geo.height * 1.18)), 0.22, 1.1);
    void rf.setViewport({ x: w / 2 - (pos.x + g.geo.width / 2) * zoom, y: h / 2 - (pos.y + g.geo.height / 2) * zoom, zoom }, { duration: dur });
    if (pulse) markArrive(id);
    return true;
  };

  const flyToScreen = (id: string, opts: { pulse?: boolean } = {}) => {
    const s = screens.get(id);
    if (!s) {
      toast.warning(`No screen “${id}” on this board`);
      return;
    }
    const ready = reveal(s);
    const run = () => flyToScreenNow(s.id, opts.pulse ?? true);
    if (ready) run();
    else pending.current = run;
  };

  const flyToComment = (c: Comment) => {
    const { w, h } = size();
    const cur = rf.getViewport().zoom;
    if (c.screenId === null) {
      const zoom = clamp(Math.max(cur, 0.75), 0.4, 1.1);
      const fx = phone ? w / 2 : w * 0.36;
      const fy = phone ? h * 0.2 : h * 0.4;
      void rf.setViewport({ x: fx - (c.x + 110) * zoom, y: fy - (c.y + 40) * zoom, zoom }, { duration: dur });
      return true;
    }
    const s = screens.get(c.screenId);
    if (!s) return false;
    const g = layout?.screens.get(s.id);
    const pos = nodePos(s.id);
    if (!g || !pos) return false;
    const col = colOf(g.geo, c.device);
    const px = pos.x + col.shot.x + (c.x / 100) * col.shot.w;
    const py = pos.y + col.shot.y + cropY(col, c.y);
    const zoom = phone ? clamp((w - 32) / g.geo.width, 0.5, 1.25) : clamp(Math.max(cur, 0.72), 0.5, 1.1);
    const fx = phone ? w / 2 : Math.min(w * 0.38, w - 420);
    const fy = phone ? h * 0.22 : h * 0.42;
    void rf.setViewport({ x: fx - px * zoom, y: fy - py * zoom, zoom }, { duration: dur });
    return true;
  };

  const flyToSection = (app: string) => {
    if (boardUi().hidden[app]) {
      toggleSection(app, false);
      pending.current = () => flyToSectionNow(app);
      return;
    }
    flyToSectionNow(app);
  };
  const flyToSectionNow = (app: string): boolean => {
    const band = layout?.sections.find((s) => s.app === app);
    if (!band) return false;
    const { w } = size();
    const zoom = phone ? clamp((w - 16) / (LANES_X + PHONE_NODE_W + 40), 0.3, 0.7) : clamp(Math.max(rf.getViewport().zoom, 0.34), 0.34, 0.8);
    void rf.setViewport({ x: phone ? 8 : 20, y: (phone ? 60 : 18) - band.y * zoom, zoom }, { duration: dur });
    setSectionInView(app);
    return true;
  };

  const fit = () => void rf.fitView({ padding: 0.05, duration: dur, minZoom: 0.02, maxZoom: 1 });

  // Run a deferred camera move once the layout has caught up (unhidden section, narrowing off).
  useEffect(() => {
    if (!pending.current || !layout) return;
    const fn = pending.current;
    const t = requestAnimationFrame(() => {
      if (fn()) pending.current = null;
    });
    return () => cancelAnimationFrame(t);
  });

  // ---------------------------------------------------------------- viewport persistence + initial view

  const viewKey = `${boardLocalKey(uiKey, "view")}${phone ? ":phone" : ""}`;
  const saved = useMemo(() => readLocal<Viewport | null>(viewKey, null), [viewKey]);
  const [inited, setInited] = useState(false);
  const flyOnInit = useRef(true);
  const onInit = () => {
    setInited(true);
    if (saved || !layout) return;
    const first = layout.sections[0];
    if (!first) return;
    if (!q.screen && !q.comment) flyToSectionInstant(first.app);
  };
  const flyToSectionInstant = (app: string) => {
    const band = layout?.sections.find((s) => s.app === app);
    if (!band) return;
    const { w } = size();
    const zoom = phone ? clamp((w - 16) / (LANES_X + PHONE_NODE_W + 40), 0.3, 0.7) : clamp((w - 48) / Math.min(layout!.width, 2300), 0.3, 0.75);
    void rf.setViewport({ x: phone ? 8 : 24, y: (phone ? 60 : 18) - band.y * zoom, zoom });
  };
  const onMove = (v: Viewport) => {
    if (!layout) return;
    const { h } = size();
    setSectionInView(sectionAt(layout.sections, (h * 0.3 - v.y) / v.zoom));
  };
  const onMoveEnd = (v: Viewport) => {
    if (!readOnly) writeLocal(viewKey, { x: Math.round(v.x), y: Math.round(v.y), zoom: Math.round(v.zoom * 1000) / 1000 });
  };

  // ---------------------------------------------------------------- query-driven navigation

  // A work page opens on the newest thread that worked on it (desktop, when nothing else is asked for).
  const shownWork = useRef<string | null>(null);
  useEffect(() => {
    if (!work || phone || shownWork.current === work.id) return;
    const newest = [...work.taskIds].reverse().map((id) => allTasks[id]).find(Boolean);
    // Wait for the tasks to load before deciding (a page without tasks is done at once).
    if (work.taskIds.length && !newest) return;
    shownWork.current = work.id;
    if (newest && !q.panel && !q.comment && !q.task && !q.screen) setQuery({ panel: "tasks", task: newest.number }, { replace: true });
  }, [work, phone, allTasks, q.panel, q.comment, q.task, q.screen]);

  const lastScreen = useRef<string | null>(null);
  useEffect(() => {
    if (!inited || !layout || !q.screen || q.v !== null) return;
    if (lastScreen.current === q.screen) return;
    lastScreen.current = q.screen;
    flyToScreen(q.screen, { pulse: true });
  }, [inited, layout, q.screen, q.v]);
  useEffect(() => {
    if (!q.screen) lastScreen.current = null;
  }, [q.screen]);

  /**
   * A comment or a pin on a role variant: its card shows that role. A role that is not ticked (or any role on a
   * screen without variants) is offered while pins are on it (strays); a plain key on such a screen is its own role.
   */
  const showRoleOf = (screenId: string | null, key: string | null) => {
    const s = screenId ? screens.get(screenId) : undefined;
    if (!s || key === null) return;
    setCardRole(s.id, roleOfKey(key, s.variants) ?? OWN_ROLE);
  };

  /** ?devices= with the comment's device checked when its card does not show it (undefined: no change). */
  const devicesFor = (c: Comment): string | null | undefined => {
    const app = c.screenId ? apps.get(screens.get(c.screenId)?.app ?? "") : undefined;
    const next = app && c.device !== null ? withDevice(devices, apps.values(), app, c.device) : null;
    return next ? formatDevices(next, apps.values()) : undefined;
  };

  // A comment opened by a link without its device (?comment= alone: Home, a task, the command palette, a link
  // from before devices) checks its device when its card does not show it; once per comment, so unchecking
  // it afterwards sticks.
  const shownDevice = useRef<number | null>(null);
  useEffect(() => {
    if (!board || !selected || shownDevice.current === selected.number) return;
    shownDevice.current = selected.number;
    showRoleOf(selected.screenId, selected.device);
    const shown = devicesFor(selected);
    if (shown !== undefined) setQuery({ devices: shown }, { replace: true });
  }, [board, selected]);

  const flyNext = useRef<number | null>(null);
  useEffect(() => {
    if (!inited || !layout || !selected) return;
    if (flyOnInit.current || flyNext.current === selected.number) {
      // Its device column is on the way (above): fly once the cards show it.
      if (devicesFor(selected) !== undefined) return;
      flyOnInit.current = false;
      flyNext.current = null;
      if (selected.screenId) {
        const s = screens.get(selected.screenId);
        if (s && !reveal(s)) {
          pending.current = () => flyToComment(selected);
          return;
        }
      }
      flyToComment(selected);
    }
  }, [inited, layout, selected]);
  useEffect(() => {
    if (inited && !q.comment) flyOnInit.current = false;
  }, [inited, q.comment]);

  const openThread = (c: Comment, fly = false) => {
    clearDraft();
    if (fly || phone) flyNext.current = c.number;
    if (c.screenId && !screens.get(c.screenId) && !phone) setSidebar(true);
    // Desktop: the thread opens in the side panel (the tasks tab keeps it under its task).
    const shown = devicesFor(c);
    setQuery({ comment: c.number, panel: phone ? null : q.panel === "tasks" && q.task ? "tasks" : "comments", ...(shown !== undefined ? { devices: shown } : {}) }, { replace: false });
    // A device column on the way flies once it is laid out (the effect above).
    if (c.number === q.comment && (fly || phone) && shown === undefined) flyToComment(c);
  };
  const closeThread = () => setQuery({ comment: null });

  const openViewer = (screenId: string, v?: number | null, device = "") => {
    const s = screens.get(screenId);
    const on = s ? screenOn(s, device) : null;
    const ver = v ?? on?.current?.version ?? on?.versions ?? 0;
    setQuery({ screen: s?.id ?? screenId, v: ver, compare: null, device: keyParam(device, s?.variants) }, { replace: false });
  };
  const closeViewer = () => setQuery({ screen: null, v: null, compare: compareRefs ? q.compare : null, device: null });

  // Desktop: a task opens in the side panel on this board, with its comments and screens; phones get the task page.
  const openTask = (n: number) => (phone ? navigate(paths.task(slug, n)) : setQuery({ task: n, panel: "tasks", comment: null }, { replace: false }));

  // ---------------------------------------------------------------- comment mode

  const flyDraft = useRef(false);
  const startPin: BoardCtx["startPin"] = (s, x, y, opts = {}) => {
    const device = opts.device ?? "";
    // A pin on a device the card does not show (the version viewer's device switcher) checks that device,
    // so the draft pin and its composer sit on its column.
    const app = apps.get(s.app);
    const next = app ? withDevice(devices, apps.values(), app, device) : null;
    // Desktop: the composer is the Comments tab, so the side panel opens on it; Esc puts the panel back.
    const from = { panel: q.panel ?? null, comment: q.comment ?? null, task: q.task ?? null };
    if (!phone) setSidebar(true);
    setQuery({ comment: null, ...(phone ? {} : { panel: null }), ...(next ? { devices: formatDevices(next, apps.values()) } : {}) });
    // Moving to another screen keeps what was written (the marks were on the other shot).
    const prev = boardUi().draft;
    showRoleOf(s.id, device);
    startDraft({ kind: "pin", screenId: s.id, shotId: opts.shotId !== undefined ? opts.shotId : (screenOn(s, device)?.current?.id ?? null), device, x, y, target: opts.target ?? null }, from);
    if (prev && (prev.text || prev.attachments.length)) patchDraft({ text: prev.text, attachments: prev.attachments });
    // Phones: the composer sheet covers the lower half, so bring the new pin up into view (once its column
    // is laid out when it is on the way).
    if (phone && next) flyDraft.current = true;
    else if (phone) flyToComment({ screenId: s.id, device, x, y } as Comment);
  };
  useEffect(() => {
    if (draft?.kind !== "pin" || !draft.screenId) flyDraft.current = false;
    if (!flyDraft.current || !layout || draft?.kind !== "pin" || !draft.screenId) return;
    if (!layout.screens.get(draft.screenId)?.geo.cols.some((c) => c.stored === draft.device)) return;
    if (flyToComment({ screenId: draft.screenId, device: draft.device, x: draft.x, y: draft.y } as Comment)) flyDraft.current = false;
  }, [layout, draft]);
  const onPaneClick = (p: XY, commenting: boolean) => {
    // Board notes live on the base board's spots: a work page's narrowed layout has no place for them.
    if (commenting && !repin && !work) {
      if (draftHasContent()) return;
      setQuery({ comment: null });
      startDraft({ kind: "note", screenId: null, shotId: null, x: Math.round(p.x), y: Math.round(p.y) });
      return;
    }
    if (draft && !draftHasContent()) clearDraft();
    if (q.comment && !phone) closeThread();
  };

  /** A board note at a board point (the board menu's Comment here), as a click in comment mode starts one. */
  const startNote = (p: XY) => {
    if (work || !canComment || readOnly) return;
    if (draftHasContent()) return void toast.info("Finish the comment you are writing first", "Post or discard it, then add the note.");
    setQuery({ comment: null });
    startDraft({ kind: "note", screenId: null, shotId: null, x: Math.round(p.x), y: Math.round(p.y) });
  };

  const moveNode = (id: string, pos: XY, done: boolean) => {
    // Board items move in their own store (their nodes are not the layout's).
    if (id.startsWith("item:")) {
      patchItemLocally(slug, id.slice(5), pos);
      if (done) void action(() => api.updateBoardItem(slug, id.slice(5), { x: pos.x, y: pos.y }), { error: "Couldn't save the position" });
      return;
    }
    overrides.current[id] = pos;
    setNodes((ns) => ns.map((n) => (n.id === id ? ({ ...n, position: pos } as BoardNode) : n)));
    if (!done) return;
    if (id.startsWith("note:")) void action(() => api.updateComment(slug, id.slice(5), { x: pos.x, y: pos.y }));
    // Saved in the plain layout's px: band headers and frontier lanes above the lane don't count.
    else void action(() => api.savePositions(slug, { [id]: { x: pos.x, y: pos.y - (layout?.screens.get(id)?.dy ?? 0) } }), { error: "Couldn't save the position" });
  };

  // ---------------------------------------------------------------- owner actions

  const recapture = (input: { screenIds?: string[]; flowIds?: string[]; app?: string }) => {
    if (board) void capturePage({ slug, page, board }, input, "Capture queued");
  };
  const fixFlow = async (flow: Flow) => {
    const t = await action(() => api.launchTask(slug, { kind: "fix-flow", flowId: flow.id }));
    if (t) toast.success(`Thread #${t.number} is fixing “${flow.name}”`);
  };
  const splitFlow = async (flow: Flow) => {
    const t = await action(() => api.launchTask(slug, { kind: "split-flow", flowId: flow.id }));
    if (t) toast.success(`Thread #${t.number} is splitting “${flow.name}” into per-screen flows`, "Review and apply it like any thread.");
  };
  const quarantine = (flow: Flow, on: boolean) => void action(() => api.updateFlow(slug, flow.id, { quarantined: on }), { success: on ? `“${flow.name}” quarantined` : `“${flow.name}” is back` });
  const moveToWork = async (app: AppInfo) => {
    const p = await action(() => api.createPage(slug, { kind: "work", fromApp: app.id }));
    if (!p) return;
    toast.success(`${app.title} is a page in Issues & PRs now`, "It is hidden on the explore pages.");
    navigate(paths.page(slug, p));
  };
  const hideApps = (ids: string[], hide: boolean) => {
    if (!page || page.kind !== "explore" || !ids.length) return;
    const names = ids.map((id) => apps.get(id)?.title ?? project.data?.apps.find((a) => a.id === id)?.title ?? id).join(", ");
    const next = hide ? [...new Set([...page.hiddenApps, ...ids])] : page.hiddenApps.filter((a) => !ids.includes(a));
    void action(() => api.updatePage(slug, page.id, { hiddenApps: next }), { success: hide ? `${names} hidden on ${page.title}` : `${names} back on ${page.title}` });
  };
  // Work pages: before and after side by side in the version viewer. ?compare= is the before; an after
  // that is not a version (a try, a PR capture) is the one the viewer opens on by itself.
  const compare = (s: BoardScreen) => {
    const before = s.before?.version ?? null;
    const after = s.current;
    if (!before || !after) return openViewer(s.id, before ?? after?.version ?? null);
    setQuery({ screen: s.id, v: after.version ?? before, compare: before }, { replace: false });
  };
  const markIntended = async (shot: Shot, intended: boolean) => {
    const r = await action(() => api.markIntended(slug, shot.id, intended));
    if (r) toast.success(intended ? "Marked as intended: it is the new baseline" : `Sent to T3 as a regression${r.task ? `: thread #${r.task.number}` : ""}`);
  };

  // ---------------------------------------------------------------- keyboard

  const orderedOpen = useMemo(() => {
    const order = new Map((board?.screens ?? []).map((s, i) => [s.id, i]));
    return comments
      .filter((c) => c.status === "open" && c.approval !== "rejected" && (c.screenId === null || screens.has(c.screenId)))
      .sort((a, b) => (order.get(screens.get(a.screenId ?? "")?.id ?? "") ?? 1e6) - (order.get(screens.get(b.screenId ?? "")?.id ?? "") ?? 1e6) || a.number - b.number);
  }, [comments, board, screens]);
  const stepComment = (d: number) => {
    if (!orderedOpen.length) return;
    const i = selected ? orderedOpen.findIndex((c) => c.id === selected.id) : -1;
    const next = orderedOpen[(i + d + orderedOpen.length) % orderedOpen.length];
    openThread(next, true);
  };
  const active = !!board && !compareRefs;
  useShortcut("c", () => setMode("comment"), { description: "Comment mode", group: "Board", enabled: active && canComment && !readOnly });
  useShortcut("m", () => setMode("move"), { description: "Move mode", group: "Board", enabled: active });
  useShortcut("f", fit, { description: "Fit the board", group: "Board", enabled: active });
  useShortcut("0", () => void rf.zoomTo(1, { duration: 200 }), { description: "Zoom to 100%", group: "Board", enabled: active });
  useShortcut("+", () => void rf.zoomIn({ duration: 160 }), { description: "Zoom in", group: "Board", enabled: active });
  useShortcut("=", () => void rf.zoomIn({ duration: 160 }), { description: "Zoom in", group: "Board", enabled: active, hidden: true });
  useShortcut("-", () => void rf.zoomOut({ duration: 160 }), { description: "Zoom out", group: "Board", enabled: active });
  // While a draft is on an element, [ and ] step its target (ElementCrumbs) instead.
  const stepping = active && !draft?.target;
  useShortcut("[", () => stepComment(-1), { description: "Previous comment", group: "Board", enabled: stepping });
  useShortcut("]", () => stepComment(1), { description: "Next comment", group: "Board", enabled: stepping });
  // Esc, one step at a time: the draft (the panel goes back to where it was), the comment, the thread, then Files, Git
  // or Design back to Comments, then comment mode. The review overlay is a layer and closes itself first.
  useShortcut(
    "esc",
    () => {
      if (draft) {
        // In the text field Esc first lets go of it, so a stray Esc never drops what was written.
        if (draftHasContent() && isEditableTarget(document.activeElement)) return void (document.activeElement as HTMLElement).blur();
        return dropDraft();
      }
      if (repin) return setRepin(null);
      if (annotateEscape()) return;
      if (q.comment) return closeThread();
      if (q.task) return setQuery({ task: null });
      if (q.panel === "files" || q.panel === "git" || q.panel === "design") return setQuery({ panel: null });
      if (mode === "comment") return setMode("move");
    },
    { description: "Close, one step back", group: "Board", enabled: active, allowInInput: true },
  );

  // ⌘V / Ctrl+V on the board (not in a field or a dialog): an image or text becomes a board item in the middle of the view.
  useEffect(() => {
    if (!owner || readOnly || work || !board || compareRefs) return;
    const onPaste = (e: ClipboardEvent) => {
      const data = e.clipboardData;
      if (!data || isEditableTarget(e.target) || hasOpenLayer()) return;
      const hasImage = [...data.files].some((f) => f.type.startsWith("image/"));
      if (!hasImage && !data.getData("text/plain").trim()) return;
      const el = canvasRef.current;
      if (!el) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      void pasteData(slug, data, rf.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 }));
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [owner, readOnly, work, board, compareRefs, slug, rf]);

  // ---------------------------------------------------------------- sidebar / sheets

  // Files and Git are the owner's, on a board that is a page.
  const ownerTabs = owner && !!page;
  const sidebarOpen = !phone && (sidebarPref || (!!q.panel && q.panel !== "branch")) && !compareRefs;
  const sidebarTab: SidebarTab = q.panel === "tasks" ? "tasks" : (q.panel === "files" || q.panel === "git" || q.panel === "design") && ownerTabs ? q.panel : "comments";
  const [newFlow, setNewFlow] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [timeTravel, setTimeTravel] = useState(false);
  // This page's comments (as its comments panel lists them).
  const openCount = comments.filter((c) => c.status === "open" && c.approval !== "rejected" && (c.screenId ? !offPage.has(c.screenId) : !work)).length;
  const anyWorking = Object.values(allTasks).some((t) => t.projectId === projectId && BUSY_TASK_STATES.includes(t.state));
  const viewerOpen = !!q.screen && q.v !== null;
  // Sign-ins are the setup's: "Add sign-in" anywhere opens that section.
  const openSignIns = () => navigate(paths.setup(slug, "sign-ins"));

  // The actions never change, and the context only when something in it does: every card on the board reads it.
  const actions = useActions<BoardActions>({
    // A pin click: fly only when the side panel opens with it (the canvas narrows and the pin may move off view).
    openThread: (c) => openThread(c, !sidebarOpen),
    openViewer,
    flyToScreen,
    startPin,
    moveNode,
    openTask,
    markIntended: (shot, i) => void markIntended(shot, i),
    recapture,
    fixFlow: (f) => void fixFlow(f),
    splitFlow: (f) => void splitFlow(f),
    quarantine,
    openAccounts: openSignIns,
    moveToWork: (a) => void moveToWork(a),
    hideApp: (app, hide) => hideApps([app], hide),
    compare,
    startNote,
    fit,
  });
  const ctx = useSameObject<BoardCtx | null>(board
    ? {
        slug,
        projectId: board.project.id as Id,
        board,
        owner,
        canComment,
        readOnly,
        page,
        // Positions are saved for the board as it was before devices (each app's primary device).
        canMove: owner && !work && primaryOnly,
        // Work pages capture from a PR's worktree only (a task's tries come from its turns).
        canCapture: owner && !readOnly && (!work || !!work.pr),
        offPage,
        screens,
        apps,
        pins,
        strays,
        devices,
        tasks: allTasks,
        tasksByNumber,
        runsByFlow,
        flows,
        openCounts,
        designChanged,
        ...actions,
      }
    : null);

  // Floating panel (desktop): the composer, or the open thread next to its pin.
  let anchor: Anchor | null = null;
  if (layout && !phone) {
    // A pin's composer is the side panel's Comments tab; only a sticky note's floats by it.
    if (draft) {
      if (draft.kind === "note") anchor = { nodeId: null, dx: draft.x + 220, dy: draft.y + 30, flipDx: 220 };
    } else if (selected) {
      if (selected.screenId === null) anchor = { nodeId: `note:${selected.id}`, dx: 220, dy: 16 };
      else {
        const s = screens.get(selected.screenId);
        const g = s ? layout.screens.get(s.id) : null;
        const col = g ? colOf(g.geo, selected.device) : null;
        if (s && g && col) anchor = { nodeId: s.id, dx: g.geo.width - 14, dy: col.shot.y + cropY(col, selected.y), flipDx: g.geo.width - 28 };
      }
    }
  }

  const empty = board && board.screens.length === 0;
  const sectionsForTabs = useMemo(() => (board?.sections ?? []).filter((s) => !hiddenApps?.includes(s.app.id)).map((s) => ({ id: s.app.id, title: s.app.title, platform: s.app.platform })), [board, hiddenApps]);
  const showApps = useEvent((ids: string[]) => hideApps(ids, false));
  const projectApps = project.data?.apps;
  const hiddenTabs = useMemo<HiddenApps | null>(
    () => (page && hiddenApps?.length ? { page: page.title, apps: hiddenApps.map((id) => ({ id, title: projectApps?.find((a) => a.id === id)?.title ?? id })), onShow: owner ? showApps : null } : null),
    [page, hiddenApps, projectApps, owner, showApps],
  );

  // Desktop: the project nav lists the sections under this page's row (navSections.ts) while the board is on screen.
  const navKey = navPageKey(page);
  const jumpToSection = useEvent(flyToSection);
  const comparing = !!compareRefs;
  useEffect(() => {
    if (!board || comparing) {
      clearNavSections(navKey);
      return;
    }
    setNavSections({ pageKey: navKey, sections: sectionsForTabs.map((s) => ({ ...s, hidden: !!hidden[s.id] })), hiddenApps: hiddenTabs, jump: jumpToSection });
  }, [navKey, board, comparing, sectionsForTabs, hidden, hiddenTabs, jumpToSection]);
  useEffect(() => () => clearNavSections(navKey), [navKey]);

  const taskBanner = q.task ? tasksByNumber.get(q.task) : null;
  const uncaptured = !!env && !!board && board.screens.length > 0 && board.screens.every((s) => !s.current);
  const stale = env && board ? board.screens.filter((s) => s.badges.includes("stale")).length : 0;
  const pageName = page ? page.title : (project.data?.baseBranch ?? "Board");
  const roleFilter = bands && !work && bands.used.length > 1 && <RoleFilter bands={bands.used} value={role} />;
  const appList = useMemo(() => [...apps.values()], [apps]);
  const deviceFilter = boardDevices(appList).length > 1 && <DeviceFilter apps={appList} value={devices} />;
  // Desktop: sections, roles and devices in one View popover (phones keep their chips over the canvas).
  const viewMenu = !phone && <ViewMenu sections={sectionsForTabs} onJump={flyToSection} hiddenApps={hiddenTabs} bands={work ? null : (bands?.used ?? null)} role={role} apps={appList} devices={devices} />;

  const closePanel = () => {
    setSidebar(false);
    if (q.panel) setQuery({ panel: null });
  };
  // The side panel's toggle (it replaces the old comments button; the Comments tab carries the count).
  const panelToggle = !phone && (
    <IconButton
      icon="sidebar"
      label={sidebarOpen ? "Hide the side panel" : `Show the side panel: ${plural(openCount, "open comment")}`}
      size="sm"
      pressed={sidebarOpen}
      className="board-panel-toggle"
      onClick={() => (sidebarOpen ? closePanel() : setSidebar(true))}
    />
  );
  const ttLabel = q.ref ? (compareRefs ? `${compareRefs.a} ↔ ${compareRefs.b === "working" ? "now" : compareRefs.b}` : q.ref) : null;

  const topBar = (
    <TopBar
      className="board-topbar"
      project={slug}
      title={compareRefs ? "Compare" : page && !phone ? <PageTitle page={page} checkoutBranch={board?.git?.branch ?? null} /> : pageName}
      docTitle={refLens ? `${pageName} at ${refLens}` : compareRefs ? "Compare refs" : pageName}
      navShowsPage={!compareRefs}
      center={board && !compareRefs && viewMenu ? <div className="board-topbar__center">{viewMenu}</div> : undefined}
      actions={
        ctx ? (
          work ? (
            <>
              {/* Phones edit the scope from WorkTopBar's Change sheet. */}
              {owner && !phone && (
                <Button size="sm" variant="ghost" icon="layers" onClick={openScope} title="Pick the screens this change touches">
                  Scope
                </Button>
              )}
              <WorkTopBar slug={slug} page={work} board={board!} />
              {panelToggle}
            </>
          ) : (
            <>
              {isBase && <BranchButton openFromQuery={q.panel === "branch"} timeTravel={owner && !phone ? { current: q.ref, compare: compareRefs ? compareRefs.b : null } : null} />}
              {phone ? (
                owner ? (
                  <CaptureMenu
                    onNewFlow={() => setNewFlow(true)}
                    onMemory={() => setMemoryOpen(true)}
                    onTimeTravel={isBase ? () => setTimeTravel(true) : undefined}
                    timeTravelLabel={isBase ? ttLabel : null}
                    onPanel={ownerTabs ? (panel) => setQuery({ panel, comment: null }) : undefined}
                  />
                ) : (
                  isBase && <TimeTravelButton refName={q.ref} compare={compareRefs ? compareRefs.b : null} />
                )
              ) : (
                <>
                  {/* Time travel is in the branch menu; the pill shows only while travelling (guests keep the button). */}
                  {isBase && (!owner || q.ref) && <TimeTravelButton refName={q.ref} compare={compareRefs ? compareRefs.b : null} />}
                  {owner && <CaptureMenu onNewFlow={() => setNewFlow(true)} onMemory={() => setMemoryOpen(true)} />}
                </>
              )}
              {panelToggle}
            </>
          )
        ) : undefined
      }
    />
  );

  if (!uiReady) return null;

  if (!board) {
    const missing = !!route && res.status === "error";
    return (
      <>
        {topBar}
        <div className="board-page">
          <div className="board-page__main">
            {res.status === "error" ? (
              <ErrorState title={refLens ? `Couldn't load the board at ${refLens}` : missing ? `Couldn't load the page “${route.slug}”` : "Couldn't load the board"} error={res.error} onRetry={res.reload} size="page" />
            ) : (
              <BoardSkeleton />
            )}
            {refLens && res.status === "error" && (
              <div className="board-page__center-action">
                <Button onClick={() => setQuery({ ref: null })}>Back to working tree</Button>
              </div>
            )}
            {missing && (
              <div className="board-page__center-action">
                <Button onClick={() => navigate(paths.board(slug))}>Go to {basePage?.title ?? project.data?.baseBranch ?? "the base page"}</Button>
              </div>
            )}
          </div>
        </div>
      </>
    );
  }

  return (
    <BoardContext.Provider value={ctx}>
      {topBar}
      <OnboardingStrip project={slug} />
      <div className={cx("board-page", sidebarOpen && "board-page--sidebar")}>
        <div className="board-page__main" ref={canvasRef}>
          {refLens && <TimeTravelBanner refName={refLens} sha={board.lens.kind === "ref" ? board.lens.sha : ""} at={board.git?.at ?? null} />}
          {env && !empty && <EnvStrip page={env} uncaptured={uncaptured} stale={stale} owner={owner} onCapture={(fetch) => void capturePage({ slug, page: env, board }, { fetch }, fetch ? `Fetching and capturing ${env.branch ?? env.title}` : `Capturing ${env.branch ?? env.title}`)} />}
          {compareRefs ? (
            <CompareRefs slug={slug} a={compareRefs.a} b={compareRefs.b} onOpen={(id) => openViewer(id)} />
          ) : empty && work ? (
            <div className="board-page__work-empty">
              <WorkEmpty slug={slug} page={work} board={board} />
            </div>
          ) : empty ? (
            <BoardEmpty
              slug={slug}
              refLens={refLens}
              owner={owner}
              env={env}
              hidden={hiddenTabs}
              exploring={[...tasksByNumber.values()].find((t) => t.kind === "explore" && (BUSY_TASK_STATES.includes(t.state) || t.state === "needs-you" || t.state === "waiting-t3")) ?? null}
              capturing={!!runs.data?.some((r) => r.trigger !== "warm")}
              onNewFlow={() => setNewFlow(true)}
            />
          ) : (
            layout && (
              <Canvas
                key={refLens ?? "working"}
                nodes={shownNodes}
                edges={layout.edges}
                setNodes={setNodes}
                defaultViewport={(!readOnly && saved) || { x: 24, y: 16, zoom: 0.4 }}
                readOnly={readOnly}
                canComment={canComment}
                onPaneClick={onPaneClick}
                onBoardMenu={(e, p) => openBoardMenu(e, p)}
                onMove={onMove}
                onMoveEnd={onMoveEnd}
                onFit={fit}
                onInit={onInit}
              >
                {phone && (sectionsForTabs.length > 1 || (bands && bands.used.length > 1 && !work) || deviceFilter) && (
                  <div className="board-phone-sections">
                    <SectionTabs sections={sectionsForTabs} onJump={flyToSection} />
                    {roleFilter}
                    {deviceFilter}
                  </div>
                )}
                {only && (
                  <div className="board-banner board-banner--narrow" role="status">
                    <Icon name="filter" size={14} />
                    Showing only the {plural(only.size, "screen")} your branch makes stale
                    <button type="button" onClick={() => setOnlyAffected(false)}>
                      Show every screen
                    </button>
                  </div>
                )}
                {repin && (
                  <div className="board-banner board-banner--repin" role="status">
                    <Icon name="pin" size={14} />
                    Click a screenshot to re-pin #{repin.number}
                    <button type="button" onClick={() => setRepin(null)}>
                      Cancel
                    </button>
                  </div>
                )}
                {taskBanner && !repin && !only && sidebarTab !== "tasks" && (
                  <div className="board-banner board-banner--task" role="status">
                    <Icon name="sparkle" size={14} />
                    Thread #{taskBanner.number}: {taskBanner.state === "review" ? `Try ${taskBanner.iterations.length} is ready` : taskBanner.title}
                    <button type="button" className="is-strong" onClick={() => (taskBanner.state === "review" ? setQuery({ review: taskBanner.number }, { replace: false }) : openTask(taskBanner.number))}>
                      {taskBanner.state === "review" ? "Review" : "Open thread"}
                    </button>
                    <IconButton icon="x" label="Dismiss" size="sm" onClick={() => setQuery({ task: null })} />
                  </div>
                )}
                {merges.length > 0 && !only && !repin && !(taskBanner && sidebarTab !== "tasks") && <RoleMergeBanner slug={slug} merges={merges} titles={board.roles} />}
                <AskBar />
                {owner && !readOnly && !work && !compareRefs && <AnnotateLayer slug={slug} />}
                {/* A sticky note's composer floats by it; a comment does too only while the side panel is hidden. */}
                {anchor && (draft || (selected && !sidebarOpen)) && (
                  <FloatingPanel anchor={anchor} label={draft ? "New comment" : `Comment #${selected?.number}`} width={draft ? 380 : 372}>
                    {draft ? <Composer draft={draft} /> : selected && <Thread comment={selected} onClose={closeThread} />}
                  </FloatingPanel>
                )}
              </Canvas>
            )
          )}
          {owner && !refLens && !compareRefs && <StationStrip slug={slug} />}
        </div>
        {sidebarOpen && (
          <aside className="board-sidebar" aria-label="Comments, threads, files and Git">
            <ResizeHandle target="panel" side="left" onCollapse={closePanel} />
            <SideTabs
              value={sidebarTab}
              onChange={(t) => setQuery({ panel: t === "comments" ? null : t, comment: null })}
              items={[
                { id: "comments", label: "Comments", icon: "comment", count: openCount || null },
                { id: "tasks", label: "Threads", icon: "sparkle", count: Object.values(allTasks).filter((t) => t.projectId === projectId && t.state === "review").length || null, countTone: "try", live: anyWorking },
                ...(ownerTabs
                  ? [
                      { id: "files" as const, label: "Files", icon: "file" as const },
                      { id: "git" as const, label: "Git", icon: "git-commit" as const },
                      { id: "design" as const, label: "Design", icon: "layers" as const, count: design.data?.changes.screens.length || null, countTone: "needs" as const },
                    ]
                  : []),
              ]}
            />
            {sidebarTab === "comments" ? (
              <CommentsPanel selected={q.comment} onOpen={(c) => openThread(c, true)} onDeselect={closeThread} composing />
            ) : sidebarTab === "tasks" ? (
              <ThreadsPanel selected={q.task ?? null} comment={q.comment} onOpenTask={openTask} onOpenComment={(c) => openThread(c, true)} onBack={() => setQuery({ task: null, comment: null })} onReview={(n) => setQuery({ review: n }, { replace: false })} />
            ) : (
              page && (sidebarTab === "files" ? <FilesSidePanel slug={slug} page={page} /> : sidebarTab === "design" ? <DesignPanel /> : <GitTreePanel slug={slug} page={page} />)
            )}
          </aside>
        )}
      </div>

      {phone && (
        <>
          <Sheet open={q.panel === "comments" && !q.comment} onClose={() => setQuery({ panel: null })} title="Comments" height="half">
            <CommentsPanel selected={q.comment} onOpen={(c) => openThread(c, true)} onDeselect={closeThread} />
          </Sheet>
          <Sheet open={q.panel === "tasks"} onClose={() => setQuery({ panel: null })} title="Threads" height="half">
            <ThreadsPanel onReview={(n) => setQuery({ review: n }, { replace: false })} />
          </Sheet>
          {ownerTabs && page && (
            <>
              <Sheet open={q.panel === "files"} onClose={() => setQuery({ panel: null })} title="Files" height="full">
                <FilesSidePanel slug={slug} page={page} />
              </Sheet>
              <Sheet open={q.panel === "git"} onClose={() => setQuery({ panel: null })} title="Git" height="full">
                <GitTreePanel slug={slug} page={page} />
              </Sheet>
              <Sheet open={q.panel === "design"} onClose={() => setQuery({ panel: null })} title="Design system" height="full">
                <DesignPanel />
              </Sheet>
            </>
          )}
          <Sheet open={!!selected && !draft} onClose={closeThread} title={selected ? `Comment #${selected.number || "…"}` : ""} height="half" modal={false} onBack={() => setQuery({ comment: null, panel: "comments" })} backLabel="All comments">
            {selected && <Thread comment={selected} compact />}
          </Sheet>
          <Sheet open={!!draft} onClose={() => clearDraft()} title={draft?.kind === "note" ? "Sticky note" : "New comment"} height="auto" modal={false}>
            {draft && <Composer draft={draft} />}
          </Sheet>
        </>
      )}

      {q.review != null && <ReviewOverlay project={slug} n={q.review} onClose={() => setQuery({ review: null })} />}
      {viewerOpen && q.screen && <VersionViewer key={q.screen} screenId={q.screen} v={q.v} compare={compareRefs ? null : q.compare} device={q.device} onClose={closeViewer} />}
      {owner && page && (q.code || q.codefind) && <CodeViewer slug={slug} page={page} path={q.code} line={q.line} find={q.codefind} task={q.codetask} />}
      <ScreenMenuHost />
      <BoardMenuHost />
      <BoardItemsHost shown={!work && !compareRefs} />
      {owner && <NewFlowDialog open={newFlow} onClose={() => setNewFlow(false)} />}
      {owner && <MemoryDialog open={memoryOpen} onClose={() => setMemoryOpen(false)} />}
      {phone && owner && isBase && <TimeTravelSheet open={timeTravel} onClose={() => setTimeTravel(false)} current={q.ref} compare={compareRefs ? compareRefs.b : null} />}
      {/* The scope editor and files panel are WorkTopBar's (one each, opened through web/src/work's openScope/openFiles). */}
    </BoardContext.Provider>
  );
}

/** A page with no screens at all: the project has none captured anywhere yet (or the page hides every app). */
function BoardEmpty({
  slug,
  refLens,
  owner,
  env,
  hidden,
  exploring,
  capturing,
  onNewFlow,
}: {
  slug: string;
  refLens: string | null;
  owner: boolean;
  env: Page | null;
  hidden: HiddenApps | null;
  /** A live explore task of the project: the board fills as its proposed lanes are captured. */
  exploring: Task | null;
  /** A capture run is queued or running. */
  capturing: boolean;
  onNewFlow: () => void;
}) {
  const explore = useExplore();
  const branch = env ? (env.branch ?? env.title) : null;
  if (!refLens && (exploring || capturing)) {
    const state = exploring ? TASK_STATE[exploring.state] : null;
    return (
      <div className="empty empty--page empty--loading" role="status" aria-live="polite">
        <Spinner size={22} />
        <div className="empty__title">{exploring ? "T3 is exploring the app" : "Capturing screens"}</div>
        <div className="empty__body">
          {exploring
            ? `Thread #${exploring.number}: ${state!.label}. Screens show up here as the flows it proposes are captured; this can take a few minutes.`
            : "The flows are running. Screens show up here as the shots land."}
        </div>
        <div className="empty__actions">
          {exploring ? (
            <Button icon="sparkle" onClick={() => navigate(paths.task(slug, exploring.number))}>
              Open thread #{exploring.number}
            </Button>
          ) : (
            <Button icon="play" onClick={() => navigate(paths.projectRuns(slug))}>
              Open Runs
            </Button>
          )}
        </div>
      </div>
    );
  }
  if (hidden && !refLens) {
    const show = hidden.onShow;
    return (
      <EmptyState
        icon="eye-off"
        title={`Every app is hidden on ${hidden.page}`}
        size="page"
        actions={
          show ? (
            <Button variant="primary" icon="eye" onClick={() => show(hidden.apps.map((a) => a.id))}>
              Show {hidden.apps.length === 1 ? hidden.apps[0].title : "them"}
            </Button>
          ) : undefined
        }
      >
        {hidden.apps.map((a) => a.title).join(", ")} {hidden.apps.length === 1 ? "is" : "are"} hidden on this page for everyone.
      </EmptyState>
    );
  }
  const actions =
    !owner || refLens ? undefined : env ? (
      <Button variant="primary" icon="refresh" onClick={() => void capturePageOf(slug, env)}>
        Capture {branch}
      </Button>
    ) : (
      <>
        <Button variant="primary" icon="play" onClick={() => void action(() => api.captureAll(slug), { success: "Capturing every flow" })}>
          Capture all
        </Button>
        <Button icon="compass" onClick={() => void explore()}>
          Explore with T3
        </Button>
        <Button icon="plus" onClick={onNewFlow}>
          New flow
        </Button>
      </>
    );
  return (
    <EmptyState icon="board" title={refLens ? `No screens at ${refLens}` : branch ? `Not captured on ${branch} yet` : "No screens yet"} size="page" actions={actions}>
      {refLens
        ? "Nothing was captured at that point in history."
        : branch
          ? `${branch} code, run locally against your .env (not the deployed site). Screens show up here once the flows reach them.`
          : "A screen shows up here once an e2e flow reaches it and takes a screenshot. Run the flows you have, or let T3 explore the app and propose some."}
    </EmptyState>
  );
}

const capturePageOf = (slug: string, page: Page) => action(() => api.capturePage(slug, page.id), { success: `Capturing ${page.branch ?? page.title}` });
