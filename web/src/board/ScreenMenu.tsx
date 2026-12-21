// The screen menu (§9, and docs/plans/design-system-and-menus.md decision 6): right-click a screen card, or "…" in
// the screen viewer, to open the screen to test it (vibeboard replays a flow up to it on a test browser or simulator
// and hands it over), open its URL in your own browser, copy its route, share it (a guest link that lands on it),
// copy its link or image, open it full size, comment on it or compare it, open the code of the element under the
// pointer or the screen's components, recapture it, or hide that element in captures (this machine's setup, never
// the repo's config). Guests get the safe part (menus.ts screenActions): comment, compare, copy link and image, full
// size. On a screen with role variants the owner edits its roles (Roles…, RolesDialog.tsx), and Open signs in as the
// role the card shows. ScreenMenuHost renders the menu at the pointer once per board, with the production
// confirmation, the share and roles dialogs and the open-session cards (OpenSession.tsx).
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import type { VibeBoardConfig } from "../../../src/shared/config";
import type { AppInfo, BoardScreen, Flow, Page, ShotRef } from "../../../src/shared/types";
import { api } from "../api";
import { navigate, routeProject, useRoute } from "../router";
import { designFrameLink, useDesignFrameFor } from "../design/flows/designIndex";
import { action, getState, useAppStore, useProject, useSetup, useTables, useViewer } from "../state";
import { useShotMap } from "../state/maps";
import { anyBoardOf } from "../state/store";
import { Button, Callout, CopyButton, Dialog, MenuList, PopoverPanel, Portal, Segmented, Select, TextField, copyText, toast, type MenuItem } from "../ui";
import { errorMessage } from "../api";
import { openElementCode } from "../code/open";
import { setMode, setViewerIntent } from "./boardStore";
import { screenActions, screenPath, shareUrl, type ScreenAction } from "./menus";
import { BoardContext, type BoardCtx } from "./context";
import { OpenSessions, startOpenSession, type OpenRequest } from "./OpenSession";
import { devServerFor, flowsReaching, screenPaths, signedInAs, urlOn } from "./openScreen";
import { RolesDialog, openRolesDialog } from "./RolesDialog";
import { defaultKey, roleName, roleOfKey, variantLabel } from "./variants";
import { elementLabel, hideTarget, hitTest } from "./elementPick";
import "./screenmenu.css";

/** What a screen menu is about: the card's screen, the page it is on and the shot it shows. */
export interface ScreenMenuTarget {
  slug: string;
  page: Page | null;
  screen: BoardScreen;
  shot: ShotRef | null;
  side: "before" | "after" | null;
  /** The card column's stored device ("" or absent: the app's primary); a role variant's key ("@member") on cards with roles. */
  device?: string;
}

interface OpenMenu {
  seq: number;
  target: ScreenMenuTarget;
  /** The pointer (viewport px). */
  x: number;
  y: number;
  /** Where on the shot it was opened (% of the shot), for Comment here; null off the shot. */
  point: { x: number; y: number } | null;
}

interface ScreenMenuState {
  menu: OpenMenu | null;
  /** Production data: the open waiting for the owner's yes. */
  confirm: OpenRequest | null;
  /** Mounted hosts: the viewer's button renders the confirmation itself when there is none. */
  hosts: number;
  /** Share this screen: the screen a guest link is being made for. */
  share: ScreenMenuTarget | null;
}

const useScreenMenu = create<ScreenMenuState>()(() => ({ menu: null, confirm: null, hosts: 0, share: null }));
let seq = 0;

/** onContextMenu of a screen card: show the screen menu at the pointer (guests get their part of it). */
export function openScreenMenu(event: ReactMouseEvent, target: ScreenMenuTarget): void {
  if (!getState().viewer) return;
  event.preventDefault();
  event.stopPropagation();
  useScreenMenu.setState({ menu: { seq: ++seq, target, x: event.clientX, y: event.clientY, point: shotPoint(event) } });
}

/** The pointer in % of the whole shot it is on (the card's page box, as a click in comment mode). */
function shotPoint(e: ReactMouseEvent): { x: number; y: number } | null {
  const el = (e.target as Element | null)?.closest?.(".shot-frame__viewport");
  const r = (el?.querySelector(":scope > .shot-frame__page") ?? el)?.getBoundingClientRect();
  if (!r || !r.width || !r.height) return null;
  const pct = (v: number) => Math.round(Math.max(0, Math.min(100, v * 100)) * 10) / 10;
  return { x: pct((e.clientX - r.left) / r.width), y: pct((e.clientY - r.top) / r.height) };
}

const closeMenu = (seqOf: number) => useScreenMenu.setState((s) => (s.menu?.seq === seqOf ? { menu: null } : s));

/** The board's context menu for screen cards, the production confirmation and the open-session cards. */
export function ScreenMenuHost() {
  const ctx = useContext(BoardContext);
  const route = useRoute();
  const menu = useScreenMenu((s) => s.menu);
  const owner = useViewer()?.role === "owner";
  const slug = ctx?.slug ?? routeProject(route);
  useEffect(() => {
    useScreenMenu.setState((s) => ({ hosts: s.hosts + 1 }));
    return () => useScreenMenu.setState((s) => ({ hosts: s.hosts - 1, menu: null }));
  }, []);
  const canvas = useCanvas();
  const sessions = owner && slug ? <OpenSessions slug={slug} /> : null;
  return (
    <>
      {menu && <ContextMenu key={menu.seq} menu={menu} owner={owner} />}
      {owner && <OpenConfirm />}
      {owner && <ShareScreenDialog />}
      {owner && <RolesDialog />}
      {sessions && canvas ? createPortal(sessions, canvas) : sessions}
    </>
  );
}

/** The board canvas the session cards float over (the host may be mounted outside it); null off a board. */
function useCanvas(): HTMLElement | null {
  const [canvas, setCanvas] = useState<HTMLElement | null>(null);
  // After every render: the board swaps its canvas element between loading and loaded.
  useLayoutEffect(() => {
    const el = document.querySelector<HTMLElement>(".board-page__main");
    if (el !== canvas) setCanvas(el);
  });
  return canvas;
}

function ContextMenu({ menu, owner }: { menu: OpenMenu; owner: boolean }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const id = useId();
  const close = () => closeMenu(menu.seq);
  return (
    <>
      <Portal>
        <span ref={setAnchor} className="screen-menu__anchor" style={{ left: menu.x, top: menu.y }} aria-hidden="true" />
      </Portal>
      <PopoverPanel open={!!anchor} anchor={anchor} onClose={close} placement="bottom-start" title={`${menu.target.screen.title}: screen menu`} width={300} className="menu screen-menu" role="menu" id={id} autoFocus>
        {owner ? <ScreenMenuBody target={menu.target} point={menu.point} close={close} /> : <GuestMenuBody target={menu.target} point={menu.point} close={close} />}
      </PopoverPanel>
    </>
  );
}

// ---------------------------------------------------------------- the menu

function ScreenMenuBody({ target, point, inViewer = false, close }: { target: ScreenMenuTarget; point: OpenMenu["point"]; inViewer?: boolean; close: () => void }) {
  const [view, setView] = useState<"main" | "flows">("main");
  const ref = useRef<HTMLDivElement>(null);
  const model = useScreenMenuModel(target);
  const ctx = useContext(BoardContext);
  const { screen, shot } = target;
  const onBoard = !inViewer && !!ctx;
  const element = useElementItems(target, point, onBoard, !!ctx?.readOnly);
  const designFrame = useDesignFrameFor(target.slug, screen.id);

  // Switching views replaces the focused item: move focus to the new first one (the panel focuses the first view).
  const switched = useRef(false);
  useLayoutEffect(() => {
    if (switched.current) ref.current?.querySelector<HTMLElement>("[role^='menuitem']:not(:disabled)")?.focus();
    switched.current = true;
  }, [view]);

  const item = (it: Extract<MenuItem, { id: string; onSelect: () => void }>, keepOpen = false): MenuItem => ({
    ...it,
    onSelect: () => {
      if (!keepOpen) close();
      it.onSelect();
    },
  });

  const items: MenuItem[] = [];
  if (view === "flows") {
    items.push(item({ id: "back", icon: "chevron-left", label: "Back", onSelect: () => setView("main") }, true));
    items.push({ type: "label", label: "Open with" });
    for (const f of model.flows) items.push(item({ id: `flow:${f.id}`, icon: model.icon, label: f.name, hint: `${model.signedInAs(f)}${f.id === screen.flowId ? " · its lane" : ""}`, onSelect: () => model.open(f) }));
  } else {
    if (!inViewer) items.push({ type: "label", label: screen.title });
    const built: Partial<Record<ScreenAction, MenuItem[]>> = {
      open: [
        {
          id: "open",
          icon: model.icon,
          label: `Open in ${model.where}`,
          hint: model.blocked ?? (model.home ? model.signedInAs(model.home) : undefined),
          disabled: !!model.blocked || !model.home,
          onSelect: () => model.home && model.open(model.home),
        },
        ...(!model.blocked && model.flows.length > 1 ? [{ id: "flows", icon: "layers" as const, label: "Open with another flow…", hint: `${model.flows.length} flows reach it`, onSelect: () => setView("flows") }] : []),
        // The design canvas has a frame that builds into this screen.
        ...(designFrame ? [{ id: "design", icon: "frame" as const, label: "Open design", hint: designFrame.name, onSelect: () => navigate(designFrameLink(target.slug, designFrame.id)) }] : []),
      ],
      url: model.url
        ? [
            {
              id: "url",
              icon: "external",
              label: "Open URL in my browser",
              hint: model.url.live ? model.url.label : `${model.url.label} · dev server stopped`,
              onSelect: () => window.open(model.url!.href, "_blank", "noopener,noreferrer"),
            },
          ]
        : [],
      "copy-route": model.route ? [{ id: "copy", icon: "copy", label: "Copy route", hint: model.route, onSelect: () => void copyRoute(model.route!) }] : [],
      ...linkItems(target, true),
      ...(onBoard && ctx ? boardItems(ctx, target, point) : {}),
      code: element.code ? [element.code] : [],
      hide: element.hide ? [element.hide] : [],
    };
    const access = { owner: true, canComment: !!ctx?.canComment, readOnly: !!ctx?.readOnly, onBoard, hasShot: !!shot, hasMap: !!shot?.mapHash && onBoard, canCapture: !!ctx?.canCapture, variants: !!screen.variants };
    // "Open with another flow…" switches the menu's view: it keeps the menu open.
    items.push(...assemble(screenActions(access), built, (it) => item(it, it.id === "flows")));
  }

  return (
    <div ref={ref}>
      <MenuList items={items} label={`${screen.title}: screen menu`} />
    </div>
  );
}

type ActionItem = Extract<MenuItem, { id: string; onSelect: () => void }>;

/** The menu items of `actions` (from screenActions), separators between groups, the item wrapper applied. */
function assemble(actions: (ScreenAction | "|")[], built: Partial<Record<ScreenAction, MenuItem[]>>, wrap: (it: ActionItem) => MenuItem): MenuItem[] {
  const out: MenuItem[] = [];
  let pendingSep = false;
  for (const a of actions) {
    if (a === "|") {
      pendingSep = out.length > 0;
      continue;
    }
    const list = built[a] ?? [];
    if (!list.length) continue;
    if (pendingSep && out.at(-1)?.type !== "separator" && out.at(-1)?.type !== "label") out.push({ type: "separator", id: `sep:${a}` });
    pendingSep = false;
    for (const it of list) out.push(it.type === undefined || it.type === "item" ? wrap(it as ActionItem) : it);
  }
  return out;
}

/** Guests: comment and compare on the board, the screen's link, its image and the image full size. Nothing about code. */
function GuestMenuBody({ target, point, close }: { target: ScreenMenuTarget; point: OpenMenu["point"]; close: () => void }) {
  const ctx = useContext(BoardContext);
  const built: Partial<Record<ScreenAction, MenuItem[]>> = { ...linkItems(target, false), ...(ctx ? boardItems(ctx, target, point) : {}) };
  const access = { owner: false, canComment: !!ctx?.canComment, readOnly: !!ctx?.readOnly, onBoard: !!ctx, hasShot: !!target.shot, hasMap: false, canCapture: false };
  const wrap = (it: ActionItem): MenuItem => ({ ...it, onSelect: () => (close(), it.onSelect()) });
  const items: MenuItem[] = [{ type: "label", label: target.screen.title }, ...assemble(screenActions(access), built, wrap)];
  return <MenuList items={items} label={`${target.screen.title}: screen menu`} />;
}

async function copyRoute(route: string): Promise<void> {
  const ok = await copyText(route);
  if (ok) toast.success("Route copied", route);
  else toast.error("Couldn't copy the route");
}

/** Share (owner), copy link, copy image and open full size. */
function linkItems(target: ScreenMenuTarget, owner: boolean): Partial<Record<ScreenAction, MenuItem[]>> {
  const { slug, page, screen, shot } = target;
  const link = `${window.location.origin}${screenPath(slug, page, screen.id)}`;
  return {
    share: owner ? [{ id: "share", icon: "share", label: "Share this screen…", hint: "a guest link", onSelect: () => useScreenMenu.setState({ share: target }) }] : [],
    "copy-link": [{ id: "copy-link", icon: "link", label: "Copy link", hint: "for people who can open this board", onSelect: () => void copyText(link).then((ok) => (ok ? toast.success("Link copied", link) : toast.error("Couldn't copy the link"))) }],
    "copy-image": shot ? [{ id: "copy-image", icon: "image", label: "Copy image", onSelect: () => void copyImage(shot.url) }] : [],
    "full-size": shot ? [{ id: "full-size", icon: "maximize", label: "Open full size", hint: `${shot.width} × ${shot.height}`, onSelect: () => window.open(shot.url, "_blank", "noopener,noreferrer") }] : [],
  };
}

/** The shot's PNG onto the clipboard; when the browser refuses, offers it full size instead. */
async function copyImage(url: string): Promise<void> {
  try {
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) throw new Error("no image clipboard");
    // A promise of the blob keeps the click's permission while the image loads (Safari).
    const blob = fetch(url, { credentials: "same-origin" }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.blob();
    });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    toast.success("Image copied");
  } catch {
    toast({ title: "Couldn't copy the image", body: "The browser didn't allow it. Open it full size and copy it from there.", tone: "error", action: { label: "Open full size", onClick: () => window.open(url, "_blank", "noopener,noreferrer") } });
  }
}

/** Comment, Compare, Components and Recapture: the board's own actions, when the menu is on a board. */
function boardItems(ctx: BoardCtx, { screen, shot, device = "" }: ScreenMenuTarget, point: OpenMenu["point"]): Partial<Record<ScreenAction, MenuItem[]>> {
  const out: Extract<MenuItem, { id: string }>[] = [];
  const more: Partial<Record<ScreenAction, MenuItem[]>> = {};
  if (ctx.owner && shot?.mapHash)
    more.components = [
      {
        id: "components",
        icon: "layers",
        label: "Components",
        hint: "the screen's component tree",
        onSelect: () => {
          setViewerIntent("components");
          ctx.openViewer(screen.id, null, device);
        },
      },
    ];
  if (ctx.owner && !ctx.readOnly && screen.variants) {
    const v = screen.variants;
    more.roles = [{ id: "roles", icon: "users", label: "Roles…", hint: v.ticked.map((r) => roleName(r, ctx.board.roles)).join(", "), onSelect: () => openRolesDialog(ctx.slug, screen) }];
  }
  if (ctx.owner && ctx.canCapture && !ctx.readOnly) more.recapture = [{ id: "recapture", icon: "refresh", label: "Recapture this screen", hint: screen.badges.includes("stale") || ctx.designChanged.has(screen.id) ? "it changed since the shot" : undefined, onSelect: () => ctx.recapture({ screenIds: [screen.id] }) }];
  if (ctx.canComment && !ctx.readOnly) {
    out.push(
      point
        ? { id: "comment", icon: "comment", label: "Comment here", onSelect: () => ctx.startPin(screen, point.x, point.y, { shotId: shot?.id ?? null, device }) }
        : {
            id: "comment",
            icon: "comment",
            label: "Comment",
            hint: "then click the spot",
            onSelect: () => {
              setMode("comment");
              ctx.flyToScreen(screen.id);
            },
          },
    );
  }
  if (ctx.page?.kind === "work" && screen.before && screen.current) out.push({ id: "compare", icon: "split-view", label: "Compare before and after", onSelect: () => ctx.compare(screen) });
  else if (device) out.push({ id: "compare", icon: "history", label: "Versions and compare", hint: variantLabel(device, ctx.apps.get(screen.app), screen.variants, ctx.board.roles), onSelect: () => ctx.openViewer(screen.id, null, device) });
  else if (screen.versions > 0) out.push({ id: "compare", icon: "history", label: "Versions and compare", hint: screen.versions > 1 ? `${screen.versions} versions` : undefined, onSelect: () => ctx.openViewer(screen.id, null) });
  return { ...more, comment: out.filter((i) => i.id === "comment"), compare: out.filter((i) => i.id === "compare") };
}

/**
 * For the element under the pointer (web shots with an element map): "Open code" (its innermost component's file,
 * Part B) and "Hide in captures" (its CSS form, or its nearest ancestor's; not in time travel). null items when the
 * menu is not on a shot's element map.
 */
function useElementItems({ slug, shot }: ScreenMenuTarget, point: OpenMenu["point"], enabled: boolean, readOnly: boolean): { hide: ActionItem | null; code: ActionItem | null } {
  const on = enabled && !!point && !!shot?.mapHash;
  const { map, loading } = useShotMap(slug, on ? shot?.mapHash : null, on);
  if (!on || !point) return { hide: null, code: null };
  const hit = map ? hitTest(map, (point.x / 100) * map.page.w, (point.y / 100) * map.page.h) : null;
  const found = map && hit !== null ? hideTarget(map, hit) : null;
  const el = map && hit !== null ? (map.elements[hit] ?? null) : null;
  const code: ActionItem = {
    id: "code",
    icon: "code",
    label: "Open code",
    hint: el ? elementLabel(el, 26) : loading ? "Loading the element map…" : "No element here",
    disabled: !el,
    onSelect: () => map && hit !== null && openElementCode(map, hit),
  };
  const hide: ActionItem | null = readOnly
    ? null
    : {
        id: "hide",
        icon: "eye-off",
        label: "Hide in captures",
        hint: found ? elementLabel(found.element, 26) : loading ? "Loading the element map…" : "No element here CSS can name",
        disabled: !found,
        onSelect: () => found && void hideInCaptures(slug, found.selector, elementLabel(found.element, 40)),
      };
  return { hide, code };
}

/** Hide a CSS selector in this machine's captures of the project, with Undo. */
export async function hideInCaptures(slug: string, selector: string, what: string): Promise<void> {
  const done = await action(() => api.setCaptureHide(slug, selector, true), { error: "Couldn't hide it in captures" });
  if (!done) return;
  toast({
    title: `${what} is hidden in captures`,
    body: `From the next capture on, on this machine (${selector}). The screens it was on get a new version.`,
    tone: "success",
    action: { label: "Undo", onClick: () => void action(() => api.setCaptureHide(slug, selector, false), { success: "Shown in captures again" }) },
  });
}

interface ScreenMenuModel {
  where: "test browser" | "simulator";
  icon: "monitor" | "phone";
  /** Flows that reach the screen, its home flow first. */
  flows: Flow[];
  home: Flow | null;
  /** Why it can't be opened, when it can't. */
  blocked: string | null;
  signedInAs: (f: Flow) => string;
  open: (f: Flow) => void;
  /** Open URL in my browser (web, with a route and a known dev server). */
  url: { href: string; label: string; live: boolean } | null;
  /** Copy route: the path the shot was taken at, else the screen's route. */
  route: string | null;
}

function useScreenMenuModel(target: ScreenMenuTarget): ScreenMenuModel {
  const { slug, page, screen, shot, side } = target;
  const ctx = useContext(BoardContext);
  const project = useProject(slug).data;
  const setup = useSetup(slug);
  const devServers = useTables().data?.devServers;
  // Off a board (or before it loads), the flows come from any loaded board of the project.
  const storeBoard = useAppStore((s) => (ctx ? null : anyBoardOf(s, slug)));
  const app: AppInfo | undefined = ctx?.apps.get(screen.app) ?? project?.apps.find((a) => a.id === screen.app) ?? storeBoard?.sections.find((s) => s.app.id === screen.app)?.app;
  const web = (app?.platform ?? "web") === "web";
  const service = useWebService(slug, web && app ? app.id : null);

  const flows = useMemo(
    () => flowsReaching(ctx ? ctx.flows.values() : (storeBoard?.sections.flatMap((s) => s.lanes.map((l) => l.flow)) ?? []), screen, side),
    [ctx, storeBoard, screen, side],
  );
  const home = flows[0] ?? null;
  const roles = setup.data?.roles;
  // A screen with role variants opens its flow signed in as the role its card shows (the daemon's default, with no
  // card: the primary), so the session is named after the role it really signs in as.
  const role = screen.variants ? roleOfKey(target.device ?? defaultKey(screen.variants), screen.variants) : null;
  const roleOf = (f: Flow) => (role && f.id === screen.flowId ? role : null);
  const signedIn = (f: Flow) => {
    const r = roleOf(f);
    return r ? `signed in as ${roleName(r, roles ?? ctx?.board.roles)}` : signedInAs(f, roles);
  };
  const where = web ? "test browser" : "simulator";

  let blocked: string | null = null;
  if (!app) blocked = "Unknown app";
  else if (app.runner === "custom") blocked = "Custom runners can't stop at a screen";
  else if (!home) blocked = "No flow reaches this screen";
  else if (setup.loading) blocked = "Loading the setup…";

  const production = !!setup.data?.productionData || !!page?.production;
  const open = (f: Flow) => {
    const req: OpenRequest = { slug, screen: { id: screen.id, title: screen.title }, page, side, flow: { id: f.id, name: f.name }, platform: app?.platform ?? "web", signedInAs: signedIn(f), role: roleOf(f) };
    if (production) useScreenMenu.setState({ confirm: req });
    else void startOpenSession(req);
  };

  const at = screenPaths(screen, shot);
  // "before" on a work page is the base page's: the main checkout.
  const checkout = side === "before" ? (project?.root ?? null) : (page?.checkout ?? project?.root ?? null);
  const server = web && at.open && project ? devServerFor(devServers ?? [], project.id, checkout, service) : null;
  const url = server && at.open ? urlOn(server, at.open) : null;

  return { where, icon: web ? "monitor" : "phone", flows, home, blocked, signedInAs: signedIn, open, url, route: at.copy };
}

const configs = new Map<string, Promise<VibeBoardConfig | null>>();

/** The service a web app's Playwright runs against (its baseURL): config `playwright.service`, else the first. */
function useWebService(slug: string, app: string | null): string | null {
  const [service, setService] = useState<string | null>(null);
  useEffect(() => {
    if (!app) return;
    let live = true;
    if (!configs.has(slug))
      configs.set(
        slug,
        api.config(slug).then(
          (r) => r.config,
          () => null,
        ),
      );
    void configs.get(slug)!.then((c) => {
      if (live && c) setService(c.apps[app]?.playwright?.service ?? Object.keys(c.services ?? {})[0] ?? null);
    });
    return () => {
      live = false;
    };
  }, [slug, app]);
  return service;
}

// ---------------------------------------------------------------- production data

function OpenConfirm() {
  const confirm = useScreenMenu((s) => s.confirm);
  // Keep the text while the dialog animates out.
  const last = useRef(confirm);
  if (confirm) last.current = confirm;
  const req = confirm ?? last.current;
  const close = () => useScreenMenu.setState({ confirm: null });
  const go = () => {
    if (confirm) void startOpenSession(confirm);
    close();
  };
  if (!req) return null;
  const where = req.platform === "web" ? "test browser" : "simulator";
  return (
    <Dialog
      open={!!confirm}
      onClose={close}
      size="sm"
      icon="warning"
      className="screen-open-confirm"
      title={`Open ${req.screen.title} on production data?`}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" data-autofocus onClick={go}>
            Open to look
          </Button>
        </>
      }
    >
      <p className="screen-open-confirm__lead">This signs in to production data. Test by looking only.</p>
      <p className="screen-open-confirm__what">
        vibeboard replays {req.flow.name} ({req.signedInAs}) up to {req.screen.title}, then leaves the {where} to you.
      </p>
    </Dialog>
  );
}

// ---------------------------------------------------------------- share this screen

/**
 * Share this screen: a guest link of the project (named, comment or view, with an expiry, as Settings → Sharing makes
 * them) that lands on the screen (`?to=`, which the daemon follows only to a board of a project the link covers).
 * The full link is shown once.
 */
function ShareScreenDialog() {
  const target = useScreenMenu((s) => s.share);
  // Keep the text while the dialog animates out.
  const last = useRef(target);
  if (target) last.current = target;
  const t = target ?? last.current;
  const ctx = useContext(BoardContext);
  const project = useProject(t?.slug ?? null).data;
  const sharing = useAppStore((s) => s.share);
  const [name, setName] = useState("");
  const [role, setRole] = useState<"comment" | "view">("comment");
  const [expiry, setExpiry] = useState("7");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!target) return;
    setName("");
    setRole("comment");
    setExpiry("7");
    setError(null);
    setUrl(null);
  }, [target]);
  if (!t) return null;
  const close = () => useScreenMenu.setState({ share: null });
  const projectId = ctx?.slug === t.slug ? ctx.projectId : project?.id;
  const valid = name.trim().length > 0 && !!projectId;
  const submit = async () => {
    if (!valid || !projectId) return;
    setBusy(true);
    setError(null);
    try {
      const link = await api.createGuest({ name: name.trim(), projectIds: [projectId], role, expiresInDays: expiry === "never" ? null : Number(expiry) });
      setUrl(link.url ? shareUrl(link.url, screenPath(t.slug, t.page, t.screen.id)) : null);
      if (!link.url) setError("The link was made, but the daemon didn't return its address.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!target}
      onClose={close}
      size="sm"
      icon={url ? "link" : "share"}
      className="share-screen"
      title={url ? `Link to ${t.screen.title}` : `Share ${t.screen.title}`}
      footer={
        url ? (
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary" icon="link" loading={busy} disabled={!valid} onClick={() => void submit()}>
              Create link
            </Button>
          </>
        )
      }
    >
      {url ? (
        <div className="form-stack">
          <Callout tone="warning" title="Copy it now">
            This is the only time the full link is shown. It opens the board on this screen; revoke it in Settings → Sharing.
          </Callout>
          <div className="guest-link">
            <span className="mono guest-link__url">{url}</span>
            <CopyButton text={url} label="Copy link" showLabel size="md" />
          </div>
          {sharing?.state !== "up" && <p className="muted">Sharing is off, so the link uses this machine's address. Turn sharing on in Settings → Sharing for a public one.</p>}
        </div>
      ) : (
        <form
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <TextField label="Who is it for" placeholder="Their name" value={name} onChange={(e) => setName(e.target.value)} hint="Shown on everything they write. The link sees this project's board, no code." autoFocus data-autofocus />
          <div className="field">
            <span className="field__label">Role</span>
            <Segmented<"comment" | "view">
              label="Role"
              value={role}
              onChange={setRole}
              items={[
                { id: "comment", label: "Can comment", icon: "comment" },
                { id: "view", label: "View only", icon: "eye" },
              ]}
            />
          </div>
          <Select
            label="Expires"
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
            options={[
              { value: "1", label: "In 1 day" },
              { value: "7", label: "In 7 days" },
              { value: "30", label: "In 30 days" },
              { value: "never", label: "Never" },
            ]}
          />
          {error && <Callout tone="error">{error}</Callout>}
        </form>
      )}
    </Dialog>
  );
}
