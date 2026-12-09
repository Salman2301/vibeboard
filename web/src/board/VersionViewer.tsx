// The version viewer: a screen's versions (and live tries, and on a page its own captures) with git info,
// compare modes (side by side, swipe, onion skin, pixel diff) between any two of them, and Inspect: click
// an element of a web shot to see its selector, component, source and styles (owner: hide it in captures).
// Each capture device has its own history: a switcher picks the device (?device=, absent for the primary),
// and on a screen with role variants a second one picks the role (?device= carries the variant key: "@member"),
// and a tall full-page shot scrolls at its width instead of shrinking to the stage. Beside the stage (under it on
// phones), "How to get here": the steps of the screen's flow up to its screenshot (FlowSteps.tsx).
// ?screen=x&v=n&compare=m.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Comment, Id, MapElement, ScreenDetail, Shot, ShotRef } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { setQuery } from "../router";
import { useComments, useScreen } from "../state";
import { useShotMap } from "../state/maps";
import { useShortcut } from "../shell/shortcuts";
import { Badge, Button, ErrorState, Icon, IconButton, Kbd, Portal, Segmented, Select, Spinner, cx, formatDateTime, useFocusTrap, useIsPhone, useLayer, usePresence } from "../ui";
import { useBoardCtx } from "./context";
import { ElementOverlay } from "./ElementOverlay";
import { deviceLabel, idOfStored, screenOn, unexpectedOn } from "./devices";
import { deviceOf } from "../../../src/shared/variants";
import { keyForRole, keyParam, noAccessTitle, pairOf, roleName, roleOfKey, variantGrid, viewerKey } from "./variants";
import { boxPercent, elementLabel } from "./elementPick";
import { cssWidth, isFullPage } from "./geometry";
import { Inspector } from "./Inspector";
import type { ComponentPick } from "./ComponentsPanel";
import { openElementCode } from "../code/open";
import { hideInCaptures } from "./ScreenMenu";
import { thumbUrl } from "./shotImage";
import { latestTask, pinState, readLocal, shotGitLabel, writeLocal } from "./model";
import { Annotations, Pin } from "./Pins";
import { takeViewerIntent } from "./boardStore";
import { FlowSteps } from "./FlowSteps";
import "./elements.css";

type Mode = "single" | "side" | "swipe" | "onion" | "diff";

interface Item {
  /** The shot id: a version, a try and a page capture never share one. */
  key: string;
  kind: "version" | "try" | "page";
  version: number | null;
  shot: ShotRef & Partial<Shot>;
  title: string;
  label: string | null;
  taskNumber: number | null;
  iteration: number | null;
}

const DEVICE_ICON: Record<string, "monitor" | "tablet" | "phone"> = { desktop: "monitor", tablet: "tablet", mobile: "phone" };

const MODES: { id: Mode; label: string; icon: "image" | "split-view" | "maximize" | "layers" | "diff" }[] = [
  { id: "single", label: "Single", icon: "image" },
  { id: "side", label: "Side by side", icon: "split-view" },
  { id: "swipe", label: "Swipe", icon: "maximize" },
  { id: "onion", label: "Onion skin", icon: "layers" },
  { id: "diff", label: "Pixel diff", icon: "diff" },
];

/** The shot fitted into the stage; `full`: as wide as the stage allows (up to its CSS width), scrolling down its page. */
function Fitted({ shot, children, className, style, full = null }: { shot: { width: number; height: number }; children: ReactNode; className?: string; style?: CSSProperties; full?: number | null }) {
  const ratio = shot.width / shot.height;
  const width = full ? `min(100cqw, ${Math.round(full)}px)` : `min(100cqw, calc(100cqh * ${ratio}))`;
  return (
    <div className={cx("vv-fit", full && "vv-fit--scroll", className)}>
      <div className="vv-fit__box" style={{ width, aspectRatio: `${shot.width} / ${shot.height}`, ...style }}>
        {children}
      </div>
    </div>
  );
}

/** Where the capture's first screen ends (full-page shots), in % of the shot. */
function FoldMark({ shot }: { shot: ShotRef }) {
  const cap = shot.capture;
  if (!cap?.fold) return null;
  const page = shot.height / cap.dpr;
  if (cap.fold >= page - 1) return null;
  return (
    <div className="shot-mark shot-mark--fold" style={{ top: `${(cap.fold / page) * 100}%` }} title="The first screen ends here: fixed elements show above this line only">
      <span>First screen</span>
    </div>
  );
}

/** A full-page web capture this many times taller than wide opens scrolling at its width rather than fitted. */
const TALL = 2.2;

function PinsOn({ comments, w, h, onPin }: { comments: Comment[]; w: number; h: number; onPin: (c: Comment) => void }) {
  const ctx = useBoardCtx();
  return (
    <>
      {comments.map((c) => (c.annotations.length ? <Annotations key={`a${c.id}`} items={c.annotations} w={w} h={h} /> : null))}
      {comments.map((c) => (
        <Pin key={c.id} comment={c} state={pinState(c, latestTask(c, ctx.tasks))} onClick={() => onPin(c)} />
      ))}
    </>
  );
}

function DiffView({ a, b }: { a: Item; b: Item }) {
  const ctx = useBoardCtx();
  const [st, setSt] = useState<{ key: string; url: string | null; percent: number | null; error: string | null }>({ key: "", url: null, percent: null, error: null });
  const key = `${a.shot.id}|${b.shot.id}`;
  useEffect(() => {
    let alive = true;
    api.compare(ctx.slug, a.shot.id, b.shot.id).then(
      (r) => alive && setSt({ key, url: r.url, percent: r.percent, error: null }),
      (err: unknown) => alive && setSt({ key, url: null, percent: null, error: err instanceof Error ? err.message : "Couldn't compute the diff" }),
    );
    return () => {
      alive = false;
    };
  }, [ctx.slug, a.shot.id, b.shot.id, key]);
  if (st.key !== key) {
    return (
      <div className="vv-stage__center">
        <Spinner size={20} /> Computing the pixel diff…
      </div>
    );
  }
  if (st.error || !st.url) return <ErrorState error={st.error} size="compact" />;
  return (
    <figure className="vv-figure">
      <Fitted shot={b.shot}>
        <img src={st.url} alt={`Pixel diff between ${a.title} and ${b.title}`} className="vv-img" />
      </Fitted>
      <figcaption>
        <Badge tone={st.percent === 0 ? "done" : "unexpected"} icon="diff">
          {st.percent === 0 ? "Identical" : `${st.percent}% of pixels changed`}
        </Badge>
        <span className="vv-cap">
          {a.title} → {b.title}
        </span>
      </figcaption>
    </figure>
  );
}

/**
 * The screen with the shots captured on a page other than the base one (`?page=`). Not kept in the store:
 * the viewer loads it on open, and again when the board's shot for the screen changes (a new capture).
 */
function usePageScreen(slug: string, screenId: string | null, pageId: Id | null, boardShot: string | null) {
  const [st, setSt] = useState<{ key: string; data: ScreenDetail | null; error: string | null }>({ key: "", data: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const key = screenId && pageId ? `${screenId}@${pageId}` : "";
  useEffect(() => {
    if (!screenId || !pageId) return;
    let alive = true;
    api.screen(slug, screenId, { page: pageId }).then(
      (data) => alive && setSt({ key, data, error: null }),
      (err: unknown) => alive && setSt((prev) => ({ key, data: prev.key === key ? prev.data : null, error: errorMessage(err) })),
    );
    return () => {
      alive = false;
    };
  }, [slug, screenId, pageId, key, boardShot, attempt]);
  const mine = st.key === key ? st : null;
  return { data: mine?.data ?? null, error: mine?.error ?? null, loading: !!key && !mine, reload: () => setAttempt((n) => n + 1) };
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

export function VersionViewer({ screenId, v, compare, device = null, onClose }: { screenId: string; v: number | null; compare: string | number | null; device?: string | null; onClose: () => void }) {
  const ctx = useBoardCtx();
  const phone = useIsPhone();
  const boardScreen = ctx.screens.get(screenId);
  const app = boardScreen ? ctx.apps.get(boardScreen.app) : undefined;
  // A page other than the base one: its own captures come with the screen (`pageShots`).
  const page = ctx.page && !ctx.page.base ? ctx.page : null;
  const working = useScreen(ctx.slug, page ? null : screenId);
  const paged = usePageScreen(ctx.slug, page ? screenId : null, page?.id ?? null, boardScreen?.current?.id ?? null);
  const res = page ? paged : working;
  const comments = useComments(ctx.slug).data ?? [];
  const detail = res.data;
  // The (device, role) keys the screen has captures on, split into the two switchers; ?device= picks one (absent
  // or unknown: the primary role on the primary device). Without role variants "" is always there, as before.
  const variants = boardScreen?.variants;
  const grid = useMemo(() => {
    const others = Object.keys(detail?.devices ?? boardScreen?.devices ?? {});
    const primary = !variants || !!(detail ? detail.versions.length || detail.pageShots.length || detail.candidates.length : boardScreen?.current);
    return variantGrid(primary ? ["", ...others] : others, variants);
  }, [detail, boardScreen, variants]);
  const dev = viewerKey(device, grid, variants);
  const devPart = deviceOf(dev);
  const devRole = roleOfKey(dev, variants);
  const roleTitles = ctx.board.roles;
  const [mode, setMode] = useState<Mode>(compare ? "side" : "single");
  // null: fitted, unless the shot is tall (TALL); true/false: the owner's pick.
  const [fullPick, setFullPick] = useState<boolean | null>(null);
  // B when it is not picked by ?v= (a try, a page capture). On a page, the capture its board shows.
  const [pickKey, setPickKey] = useState<string | null>(() => (page && boardScreen?.current && boardScreen.current.version === null ? boardScreen.current.id : null));
  const [aKey, setAKey] = useState<string | null>(null);
  const [swipe, setSwipe] = useState(50);
  const [onion, setOnion] = useState(50);
  // The screen menu's Components opens the viewer inspecting, on the Components tab.
  const [intent] = useState(takeViewerIntent);
  const [inspect, setInspect] = useState(intent === "components");
  const [picked, setPicked] = useState<{ shotId: Id; element: number } | null>(null);
  // Elements outlined together: a component's, picked in the inspector's Components tab.
  const [highlight, setHighlight] = useState<number[] | null>(null);
  // "How to get here", open or folded (remembered; phones start folded: the shot needs the height there).
  const stepsKey = phone ? "vb.viewer.steps.phone" : "vb.viewer.steps";
  const [stepsOpen, setStepsOpen] = useState(() => readLocal(stepsKey, !phone));
  const toggleSteps = () => {
    writeLocal(stepsKey, !stepsOpen);
    setStepsOpen(!stepsOpen);
  };
  /** The flow that owns the screen: its steps are the way to it. */
  const ownerFlow = boardScreen ? ctx.flows.get(boardScreen.flowId) : undefined;
  const [mounted, state] = usePresence(true, 160);
  const panelRef = useRef<HTMLDivElement>(null);
  useFocusTrap(panelRef, mounted, { autoFocus: false, restore: true });
  // Focus the dialog itself (not the close button: its tooltip would pop up on open).
  useEffect(() => {
    if (!mounted) return;
    const t = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(t);
  }, [mounted]);

  const items = useMemo<Item[]>(() => {
    if (!detail) return [];
    const taskNumber = (s: Shot) => (s.taskId ? (ctx.tasks[s.taskId]?.number ?? null) : null);
    const on = dev ? (detail.devices?.[dev] ?? null) : null;
    const boardOn = boardScreen ? screenOn(boardScreen, dev) : null;
    const versions: Item[] = ((dev ? (on?.versions ?? []) : detail.versions) as Shot[]).map((s) => ({ key: s.id, kind: "version", version: s.version, shot: s, title: `v${s.version}`, label: s.label, taskNumber: taskNumber(s), iteration: s.iteration }));
    const captures: Item[] = ((dev ? on?.pageShots : detail.pageShots) ?? []).map((s, i) => ({ key: s.id, kind: "page", version: null, shot: s, title: `Capture ${i + 1}`, label: s.label, taskNumber: taskNumber(s), iteration: s.iteration }));
    const tries: Item[] = (boardOn?.candidates ?? (dev ? on?.candidates : detail.candidates) ?? [])
      .slice()
      .reverse()
      .map((c) => ({ key: c.id, kind: "try", version: null, shot: c, title: `Try ${c.iteration} of #${c.taskNumber}`, label: null, taskNumber: c.taskNumber, iteration: c.iteration }));
    // One item per shot (a task's try can also be a capture on its page).
    const seen = new Set<string>();
    const list = [...versions, ...captures, ...tries].filter((it) => !seen.has(it.key) && !!seen.add(it.key));
    // What the card shows when no list has it (a work page's after: a reviewed task's last try).
    const cur = boardOn?.current;
    if (cur && !seen.has(cur.id)) {
      const n = taskNumber(cur);
      list.push({ key: cur.id, kind: cur.taskId ? "try" : "page", version: cur.version, shot: cur, title: n && cur.iteration ? `Try ${cur.iteration} of #${n}` : "On the board", label: cur.label, taskNumber: n, iteration: cur.iteration });
    }
    return list;
  }, [detail, boardScreen, ctx.tasks, dev]);

  const versions = items.filter((i) => i.kind === "version");
  const captures = items.filter((i) => i.kind === "page");
  const tries = items.filter((i) => i.kind === "try");
  const latest = versions[versions.length - 1] ?? null;
  // ?v= and ?compare= name a version by number (older links) or any item by shot id.
  const byParam = (p: string | number | null) => (p === null || p === "" ? null : (items.find((i) => i.key === String(p)) ?? items.find((i) => i.kind === "version" && i.version === Number(p)) ?? null));
  const bItem = (pickKey && items.find((i) => i.key === pickKey)) || byParam(v) || latest || captures[captures.length - 1] || items[0] || null;
  const bIndex = bItem ? items.indexOf(bItem) : -1;
  const aItem = (aKey && items.find((i) => i.key === aKey && i.key !== bItem?.key)) || (compare !== null && byParam(compare) !== bItem ? byParam(compare) : null) || (bIndex > 0 ? items[bIndex - 1] : items[bIndex + 1]) || null;
  const comparing = mode !== "single" && !!aItem;
  /** The shots this screen's card shows on the board (a work page shows a before and an after). */
  const boardShot = boardScreen ? (screenOn(boardScreen, dev)?.current ?? null) : null;
  /** The device's current shot when it changed unexpectedly with no call on it yet. */
  const unexpected = boardScreen ? unexpectedOn(boardScreen, dev) : null;
  const onBoard = (it: Item) => it.shot.id === boardShot?.id || (!dev && !!boardScreen?.before && it.shot.id === boardScreen.before.id);
  /** "Desktop · as member", or the device alone (the role alone on an app with one device). */
  const variantName = (() => {
    const name = deviceLabel(idOfStored(app ?? { runner: "custom" }, devPart)) || "Primary";
    const role = grid.roles.length > 1 && devRole ? roleName(devRole, roleTitles) : null;
    if (!role) return name;
    return grid.devices.length > 1 ? `${name} · as ${role}` : `As ${role}`;
  })();
  const pickDevice = (d: string) => {
    if (d === dev) return;
    setAKey(null);
    setPicked(null);
    // On a page, the device's capture its board shows; elsewhere its latest version.
    const cur = boardScreen ? screenOn(boardScreen, d)?.current : null;
    setPickKey(page && cur && cur.version === null ? cur.id : null);
    setQuery({ device: keyParam(d, variants), v: cur?.version ?? null, compare: null });
  };

  // Inspect: one element map at a time, the B shot's in single mode. Off on phones.
  const bShot = bItem?.shot ?? null;
  const canInspect = !phone && !!bShot?.mapHash;
  const inspecting = inspect && canInspect && !comparing;
  const map = useShotMap(ctx.slug, bShot?.mapHash ?? null, inspecting);
  const element = picked && picked.shotId === bShot?.id ? picked.element : null;
  useLayer(true, { modal: true, onEscape: element !== null ? () => setPicked(null) : onClose });

  const select = (it: Item) => {
    if (it.kind === "version") {
      setPickKey(null);
      setQuery({ v: it.version });
    } else setPickKey(it.key);
  };
  const step = (d: number) => {
    if (bIndex < 0) return;
    const next = items[Math.max(0, Math.min(items.length - 1, bIndex + d))];
    if (next && next !== bItem) select(next);
  };
  const setA = (key: string) => {
    setAKey(key);
    const it = items.find((i) => i.key === key);
    if (it?.version) setQuery({ compare: it.version });
  };

  useShortcut("left", () => step(-1), { description: "Older version", group: "Viewer", allowInLayer: true });
  useShortcut("right", () => step(1), { description: "Newer version", group: "Viewer", allowInLayer: true });
  useShortcut("b", () => setMode((m) => (m === "side" ? "single" : "side")), { description: "Compare side by side", group: "Viewer", allowInLayer: true });
  useShortcut("d", () => setMode((m) => (m === "diff" ? "single" : "diff")), { description: "Pixel diff", group: "Viewer", allowInLayer: true });
  useShortcut("i", () => toggleInspect(), { description: "Inspect elements", group: "Viewer", allowInLayer: true, enabled: canInspect });

  // Phone: swipe the stage sideways to step.
  const touch = useRef<{ x: number; y: number } | null>(null);

  const pinsFor = (it: Item | null) => (it ? comments.filter((c) => c.screenId === screenId && c.shotId === it.shot.id && c.approval !== "rejected") : []);
  const openPin = (c: Comment) => {
    onClose();
    setTimeout(() => ctx.openThread(c), 30);
  };

  const toggleInspect = () => {
    if (inspecting) return setInspect(false);
    setInspect(true);
    setMode("single");
  };
  // A pin on the picked element of the shot the board shows, with the composer open on the board.
  const commentOn = (el: MapElement, pick?: ComponentPick) => {
    const shot = bShot;
    if (!boardScreen || !shot?.mapHash || !map.map) return;
    const box = boxPercent(map.map, el);
    const round = (n: number) => Math.round(n * 10) / 10;
    // A pick from the Components tab makes the comment about that component (the daemon builds it from its map).
    const ref = { mapHash: shot.mapHash, element: el.i, ...(ctx.owner && pick ? pick : {}) };
    onClose();
    setTimeout(() => ctx.startPin(boardScreen, round(box.x + box.w / 2), round(box.y + box.h / 2), { shotId: shot.id, device: dev, target: ref }), 30);
  };
  const onHide = ctx.owner && !ctx.readOnly ? (selector: string, el: MapElement) => void hideInCaptures(ctx.slug, selector, elementLabel(el, 40)) : null;
  // Single mode: a tall full-page shot scrolls at its width (its CSS width at most) instead of shrinking to the
  // stage. Only web full-page captures: a phone screenshot (a 20:9 Android one is past TALL too) stays fitted.
  const pageShot = !!bShot && isFullPage(bShot);
  const tall = pageShot && bShot.height > bShot.width * TALL;
  const full = !comparing && pageShot && (fullPick ?? tall) ? cssWidth(bShot, idOfStored(app ?? { runner: "custom" }, devPart)) : null;
  const canPin = ctx.canComment && !ctx.readOnly && !!boardScreen && !!bItem && onBoard(bItem);
  const pinHint = !ctx.canComment || ctx.readOnly ? null : "Comments pin on the screenshot the board shows: pick it in the strip below to comment on an element.";

  const figure = (it: Item, caption: string, withPins = true) => {
    const pins = withPins ? pinsFor(it) : [];
    const cap = it.shot.capture;
    return (
      <figure className="vv-figure">
        <Fitted shot={it.shot} full={it === bItem ? full : null}>
          <img src={it.shot.url} alt={`${boardScreen?.title ?? screenId}, ${it.title}`} className="vv-img" />
          <FoldMark shot={it.shot} />
          {inspecting && it === bItem && it.shot.mapHash && (
            <ElementOverlay slug={ctx.slug} shot={it.shot} mode="inspect" selected={element} onPick={(_target, _x, _y, ref) => setPicked({ shotId: it.shot.id, element: ref.element })} onCode={ctx.owner ? openElementCode : null} highlight={ctx.owner ? highlight : null} />
          )}
          <PinsOn comments={pins} w={it.shot.width} h={it.shot.height} onPin={openPin} />
        </Fitted>
        <figcaption>
          <b>{caption}</b>
          <span className="vv-cap">{it.title}</span>
          {onBoard(it) && <span className="vv-latest">On the board</span>}
          {it.kind === "try" && <Badge tone="try">Not applied</Badge>}
          {it.shot.access === "none" && (
            <Badge tone="neutral" icon="lock" title={noAccessTitle(roleName(roleOfKey(it.shot.device, variants) ?? "", roleTitles))}>
              No access
            </Badge>
          )}
          {cap?.cut && (
            <Badge tone="neutral" icon="minimize" title={`The capture stops at ${Math.round(it.shot.height / cap.dpr).toLocaleString()} of ${cap.cut.toLocaleString()} px`}>
              Cut · page is {cap.cut.toLocaleString()} px
            </Badge>
          )}
          {!!cap?.hidden && (
            <Badge tone="neutral" icon="eye-off" title="Elements hidden in this capture (dev overlays, capture.hide, Hide in captures)">
              {cap.hidden} hidden
            </Badge>
          )}
        </figcaption>
      </figure>
    );
  };

  let stage: ReactNode;
  if (res.loading) {
    stage = (
      <div className="vv-stage__center">
        <Spinner size={20} /> Loading versions…
      </div>
    );
  } else if (!detail || !bItem) {
    stage = <ErrorState error={res.error ?? "This screen has no captures yet."} onRetry={res.reload} />;
  } else if (!comparing) {
    stage = figure(bItem, bItem === latest ? "Latest" : bItem.kind === "try" ? "Try" : bItem.kind === "page" ? (page?.title ?? "Page") : "Version");
  } else if (mode === "side") {
    stage = (
      <div className="vv-side">
        {figure(aItem!, "A")}
        {figure(bItem, "B")}
      </div>
    );
  } else if (mode === "swipe") {
    stage = (
      <figure className="vv-figure">
        <Fitted shot={bItem.shot} className="vv-swipe">
          <img src={aItem!.shot.url} alt={`A: ${aItem!.title}`} className="vv-img" />
          <img src={bItem.shot.url} alt={`B: ${bItem.title}`} className="vv-img vv-img--over" style={{ clipPath: `inset(0 0 0 ${swipe}%)` }} />
          <span className="vv-swipe__handle" style={{ left: `${swipe}%` }} aria-hidden="true">
            <span className="vv-swipe__knob">
              <Icon name="chevron-left" size={12} />
              <Icon name="chevron-right" size={12} />
            </span>
          </span>
          <span className="vv-swipe__tag vv-swipe__tag--a">A · {aItem!.title}</span>
          <span className="vv-swipe__tag vv-swipe__tag--b">B · {bItem.title}</span>
          <input type="range" min={0} max={100} value={swipe} onChange={(e) => setSwipe(Number(e.target.value))} className="vv-swipe__range" aria-label="Swipe between A and B" />
        </Fitted>
      </figure>
    );
  } else if (mode === "onion") {
    stage = (
      <figure className="vv-figure">
        <Fitted shot={bItem.shot}>
          <img src={aItem!.shot.url} alt={`A: ${aItem!.title}`} className="vv-img" />
          <img src={bItem.shot.url} alt={`B: ${bItem.title}`} className="vv-img vv-img--over" style={{ opacity: onion / 100 }} />
        </Fitted>
        <figcaption className="vv-onion">
          <span>A · {aItem!.title}</span>
          <input type="range" min={0} max={100} value={onion} onChange={(e) => setOnion(Number(e.target.value))} aria-label="Opacity of B over A" />
          <span>B · {bItem.title}</span>
        </figcaption>
      </figure>
    );
  } else {
    stage = <DiffView a={aItem!} b={bItem} />;
  }

  const info = bItem && (
    <div className="vv-info">
      <span className="vv-info__title">
        {bItem.title}
        {bItem.label && <span className="vv-info__label"> · {bItem.label}</span>}
      </span>
      {bItem.shot.createdAt && <span className="vv-info__meta">{formatDateTime(bItem.shot.createdAt)}</span>}
      {bItem.shot.git && (
        <span className="vv-info__meta">
          <Icon name="git-commit" size={12} />
          <code>{shotGitLabel(bItem.shot as Shot)}</code>
          {bItem.shot.git.branch && <> · {bItem.shot.git.branch}</>}
        </span>
      )}
      {bItem.shot.git?.dirty && <Badge tone="uncommitted" className="badge--dashed">Uncommitted</Badge>}
      {typeof bItem.shot.diffFromPrev === "number" && <Badge tone="neutral" icon="diff">{bItem.shot.diffFromPrev}% vs previous</Badge>}
      {bItem.taskNumber && (
        <button type="button" className="board-link" onClick={() => ctx.openTask(bItem.taskNumber!)}>
          from Thread #{bItem.taskNumber}
          {bItem.iteration ? ` · Try ${bItem.iteration}` : ""}
        </button>
      )}
      {bItem.shot.unexpected && <Badge tone="unexpected" icon="warning">Unexpected change</Badge>}
      {/* The owner's call on the device's current shot, as on its card (Home links here for every device). */}
      {ctx.owner && !ctx.readOnly && unexpected && unexpected.id === bItem.shot.id && (
        <>
          <Button size="sm" variant="ghost" onClick={() => ctx.markIntended(unexpected, true)} title="Keep it: it is the new baseline">
            Intended
          </Button>
          <Button size="sm" onClick={() => ctx.markIntended(unexpected, false)} title="Send it to T3 as a regression">
            Send to T3
          </Button>
        </>
      )}
    </div>
  );

  const card = (it: Item) => {
    const n = pinsFor(it).length;
    const isB = it === bItem;
    const isA = comparing && it === aItem;
    return (
      <li key={it.key}>
        <button type="button" className={cx("vcard", isB && "is-b", isA && "is-a", it.kind === "try" && "vcard--try")} onClick={() => select(it)} aria-pressed={isB} aria-label={`${it.title}${it.label ? `, ${it.label}` : ""}`}>
          <span className={cx("vcard__thumb", it.shot.width > it.shot.height && "is-wide")}>
            <img src={thumbUrl(it.shot, 64, 2)} alt="" loading="lazy" decoding="async" />
            {(isA || isB) && <span className="vcard__ab">{isB ? "B" : "A"}</span>}
          </span>
          <span className="vcard__text">
            <span className="vcard__title">
              {it.title}
              {it === latest && <span className="vv-latest">Latest</span>}
            </span>
            <span className="vcard__label">{it.label ?? (it.kind === "try" ? "Not applied yet" : it.kind === "page" ? (onBoard(it) ? "On this page's board" : "") : it.version === 1 ? "The first capture" : "")}</span>
            <span className="vcard__meta">
              {it.shot.createdAt ? shortDate(it.shot.createdAt) : ""}
              {it.shot.git && (
                <>
                  {" · "}
                  <code className={cx(it.shot.git.dirty && !it.shot.git.committedAs && "vcard__dirty")}>{shotGitLabel(it.shot as Shot)}</code>
                </>
              )}
            </span>
            <span className="vcard__meta">
              {it.taskNumber ? `from Thread #${it.taskNumber}${it.iteration ? ` Try ${it.iteration}` : ""}` : (it.shot.git?.branch ?? "")}
            </span>
          </span>
          {n > 0 && (
            <span className="vcard__pins" title={`${n} comments made on this version`}>
              <Icon name="comment" size={10} />
              {n}
            </span>
          )}
        </button>
      </li>
    );
  };

  const options = items.map((i) => ({ value: i.key, label: `${i.kind === "page" && page ? `${page.title}: ` : ""}${i.title}${i.kind === "try" ? " (not applied)" : ""}` }));

  if (!mounted) return null;
  return (
    <Portal>
      <div className="vv-scrim" data-state={state} onClick={onClose} />
      <div ref={panelRef} className={cx("vv", phone && "vv--phone")} data-state={state} role="dialog" aria-modal="true" aria-label={`Versions of ${boardScreen?.title ?? screenId}`} tabIndex={-1}>
        <header className="vv__head">
          <div className="vv__titles">
            <h2 className="vv__title">{boardScreen?.title ?? screenId}</h2>
            <span className="vv__sub">
              {(grid.devices.length > 1 || grid.roles.length > 1) && `${variantName} · `}
              {versions.length > 1 ? `${versions.length} versions` : versions.length ? "One version so far" : "No versions"}
              {captures.length > 0 && page ? ` · ${captures.length} on ${page.title}` : ""}
              {tries.length ? ` · ${tries.length} ${tries.length === 1 ? "try" : "tries"} waiting` : ""}
            </span>
          </div>
          {grid.roles.length > 1 && (
            <Segmented
              label="Signed in as"
              size="sm"
              value={devRole ?? ""}
              onChange={(r) => pickDevice(keyForRole(grid, r, devPart, variants))}
              items={grid.roles.map((r) => {
                const captured = grid.devices.some((d) => !pairOf(grid, d, r, variants).why);
                const title = roleName(r, roleTitles);
                return { id: r, label: title, icon: "user" as const, disabled: !captured && r !== devRole, title: captured ? `Signed in as ${title}: its versions` : "Not captured yet" };
              })}
              className="vv__roles"
            />
          )}
          {grid.devices.length > 1 && (
            <Segmented
              label="Device"
              size="sm"
              value={dev}
              onChange={pickDevice}
              iconOnly={phone}
              items={grid.devices.map((d) => {
                // The devices of the role shown: a pair it has no captures of is greyed out with the reason.
                const pair = pairOf(grid, d, devRole, variants);
                const id = idOfStored(app ?? { runner: "custom" }, d);
                const name = deviceLabel(id) || "Primary";
                return { id: pair.key, label: name, icon: DEVICE_ICON[id ?? ""] ?? "square", disabled: !!pair.why && pair.key !== dev, title: pair.why ?? `${name}: its versions` };
              })}
              className="vv__devices"
            />
          )}
          {!comparing && pageShot && (tall || fullPick !== null) && (
            <Button size="sm" variant="ghost" icon={full ? "minimize" : "maximize"} pressed={!!full} onClick={() => setFullPick(!full)} title={full ? "Fit the whole shot into the stage" : "Show the page at its width and scroll down it"}>
              {full ? "Fit" : "Full page"}
            </Button>
          )}
          {canInspect && (
            <Button size="sm" variant="ghost" icon="code" pressed={inspecting} onClick={toggleInspect} title="Click an element to see its selector, component, source and styles (I)">
              Inspect
            </Button>
          )}
          {items.length > 1 && (
            <Segmented label="Viewer mode" size="sm" value={mode} onChange={setMode} iconOnly={phone} items={MODES.map((m) => ({ id: m.id, label: m.label, icon: m.icon, title: m.id === "side" ? "Side by side (B)" : m.id === "diff" ? "Pixel diff (D)" : m.label }))} className="vv__modes" />
          )}
          <IconButton icon="x" label="Close" shortcut="esc" onClick={onClose} />
        </header>
        {comparing && (
          <div className="vv__ab">
            <Select label="A" size="sm" value={aItem!.key} onChange={(e) => setA(e.target.value)} options={options.filter((o) => o.value !== bItem?.key)} />
            <Icon name="arrow-right" size={14} />
            <Select label="B" size="sm" value={bItem!.key} onChange={(e) => select(items.find((i) => i.key === e.target.value)!)} options={options} />
            {!phone && (
              <span className="vv__keys">
                <Kbd keys="left" /> <Kbd keys="right" /> step B
              </span>
            )}
          </div>
        )}
        <div className="vv__main">
          <div
            className="vv__stage"
            onTouchStart={(e) => (touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY })}
            onTouchEnd={(e) => {
              const t = touch.current;
              touch.current = null;
              if (!t || mode === "swipe" || mode === "onion") return;
              const dx = e.changedTouches[0].clientX - t.x;
              const dy = e.changedTouches[0].clientY - t.y;
              if (Math.abs(dx) > 50 && Math.abs(dx) > 1.5 * Math.abs(dy)) step(dx < 0 ? 1 : -1);
            }}
          >
            {!phone && items.length > 1 && (
              <button type="button" className="vv__nav vv__nav--prev" onClick={() => step(-1)} disabled={bIndex <= 0} aria-label="Older version">
                <Icon name="chevron-left" size={20} />
              </button>
            )}
            {stage}
            {!phone && items.length > 1 && (
              <button type="button" className="vv__nav vv__nav--next" onClick={() => step(1)} disabled={bIndex >= items.length - 1} aria-label="Newer version">
                <Icon name="chevron-right" size={20} />
              </button>
            )}
          </div>
          {inspecting && (
            <Inspector
              map={map.map}
              loading={map.loading}
              error={map.error}
              element={element}
              onSelect={(i) => bShot && setPicked({ shotId: bShot.id, element: i })}
              onClose={() => {
                setInspect(false);
                setPicked(null);
                setHighlight(null);
              }}
              onComment={canPin ? commentOn : null}
              commentHint={pinHint}
              onHide={onHide}
              onCode={ctx.owner ? openElementCode : null}
              onHighlight={ctx.owner ? setHighlight : null}
              guest={!ctx.owner}
              initialTab={intent === "components" ? "components" : "element"}
            />
          )}
          {/* One panel beside the stage at a time: the inspector takes the place of the steps. */}
          {!phone && !inspecting && boardScreen && ownerFlow && <FlowSteps screen={boardScreen} flow={ownerFlow} open={stepsOpen} onToggle={toggleSteps} variant="side" />}
        </div>
        {info}
        {phone && boardScreen && ownerFlow && <FlowSteps screen={boardScreen} flow={ownerFlow} open={stepsOpen} onToggle={toggleSteps} variant="stacked" />}
        {items.length > 0 && (
          <div className="vv__strips">
            <ol className="vv__strip" aria-label="Versions">
              {versions.map(card)}
            </ol>
            {captures.length > 0 && (
              <>
                <div className="vv__strip-label vv__strip-label--page">Captured on {page?.title ?? "this page"}</div>
                <ol className="vv__strip" aria-label={`Captures on ${page?.title ?? "this page"}`}>
                  {captures.map(card)}
                </ol>
              </>
            )}
            {tries.length > 0 && (
              <>
                <div className="vv__strip-label">Tries waiting for review</div>
                <ol className="vv__strip vv__strip--tries" aria-label="Tries">
                  {tries.map(card)}
                </ol>
              </>
            )}
          </div>
        )}
      </div>
    </Portal>
  );
}
