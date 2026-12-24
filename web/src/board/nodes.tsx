// Board nodes (section bands, lanes, screens, sticky notes) and the step edge; role band headers and
// frontier lanes live in roles.tsx and frontier.tsx.
import { memo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Handle, Position, useInternalNode, type EdgeProps, type NodeProps } from "@xyflow/react";
import type { Annotation, AppInfo, BoardScreen, ElementMap, Flow, ScreenBadge, Shot } from "../../../src/shared/types";
import { splitCount, splitPlan } from "../../../src/shared/flowsteps.ts";
import { navigate, paths, useQueryPick } from "../router";
import { Badge, Button, Icon, Menu, ScreenBadgeChip, Tooltip, cx, plural, type IconName, type MenuItem } from "../ui";
import { patchDraft, setCardRole, setSide, setUnfolded, toggleSection, useBoardUi, type ScreenSide } from "./boardStore";
import { isCommentMark, pinForMark } from "./annotations";
import { useBoardCtx, type BoardCtx } from "./context";
import { AskButton } from "./AskBar";
import { attachToAsk } from "./askStore";
import { WORK_APP } from "../shell/NewPageDialog";
import { ElementOverlay } from "./ElementOverlay";
import { openElementCode } from "../code/open";
import { openScreenMenu } from "./ScreenMenu";
import { FrontierNodeComponent } from "./frontier";
import { BandNodeComponent } from "./roles";
import { columnShot, deviceLabel, screenOn, unexpectedOn } from "./devices";
import { OTHER_DEVICES, OWN_ROLE, defaultKey, hasRoleSwitch, keyOn, missingWhy, noAccessTitle, roleChoices, roleName, roleOfKey, shownRole, type RoleChoice } from "./variants";
import { DESK_NODE_W } from "./geometry";
import { pageHeight, type ColGeo, type Frame } from "./layout";
import { scaledUrl } from "./shotImage";
import { useShotMap } from "../state/maps";
import type { LaneNode as LaneNodeT, NoteNode as NoteNodeT, ScreenNode as ScreenNodeT, SectionNode as SectionNodeT, StepEdge as StepEdgeT } from "./layout";
import { BUSY_TASK_STATES, isUnread, latestTask, pinState, truncate } from "./model";
import { AnnotateSurface, Annotations, Pin } from "./Pins";
import { RichText } from "./RichText";
import { commentParts, scoped, textParts } from "./scoped";
import { useNodeDrag } from "./useNodeDrag";
import { ItemNodeComponent } from "./BoardItems";
import { AnnotationNodeComponent } from "./Annotate";

const hiddenHandle = { opacity: 0, width: 1, height: 1, minWidth: 0, minHeight: 0, border: 0, pointerEvents: "none" as const };

function Handles() {
  return (
    <>
      <Handle type="target" position={Position.Left} style={hiddenHandle} isConnectable={false} />
      <Handle type="source" position={Position.Right} style={hiddenHandle} isConnectable={false} />
    </>
  );
}

// ---------------------------------------------------------------- screen

const BADGE_ORDER: ScreenBadge[] = ["try-ready", "failing", "unexpected", "uncommitted", "stale", "flaky", "from-base", "proposed", "new"];

function ScreenBadges({ screen }: { screen: BoardScreen }) {
  const ctx = useBoardCtx();
  const badges = BADGE_ORDER.filter((b) => screen.badges.includes(b));
  return (
    <>
      {badges.map((b) => {
        if (b === "try-ready") {
          // The badges are the key the card shows first (another role's on the primary device when that is the primary).
          const c = screenOn(screen, defaultKey(screen.variants))?.candidates[0];
          const label = c ? `Try ${c.iteration} ready` : "Try ready";
          return (
            <button
              key={b}
              type="button"
              className="screen-node__try nodrag nopan"
              onClick={(e) => {
                e.stopPropagation();
                if (c) ctx.openTask(c.taskNumber);
              }}
              title={c ? `Review Try ${c.iteration} of Thread #${c.taskNumber}` : undefined}
            >
              <Icon name="sparkle" size={11} stroke={2.2} />
              {label}
            </button>
          );
        }
        if (b === "stale" && screen.staleBecause.length) {
          return (
            <Tooltip
              key={b}
              placement="top"
              label={
                <span className="stale-tip">
                  <b>Stale: these files changed since the shot</b>
                  {screen.staleBecause.slice(0, 8).map((f) => (
                    <span key={f} className="stale-tip__file">
                      {f}
                    </span>
                  ))}
                  {screen.staleBecause.length > 8 && <span>and {screen.staleBecause.length - 8} more</span>}
                </span>
              }
            >
              <span tabIndex={0} className="screen-node__chip-wrap">
                <ScreenBadgeChip badge={b} />
              </span>
            </Tooltip>
          );
        }
        if (b === "from-base") return <ScreenBadgeChip key={b} badge={b} label={`From ${ctx.board.project.baseBranch}`} />;
        return <ScreenBadgeChip key={b} badge={b} />;
      })}
      {ctx.owner && ctx.designChanged.has(screen.id) && (
        <Badge tone="stale" icon="layers" className="screen-node__design" title="The design system changed since this shot: see the Design tab to recapture">
          Design
        </Badge>
      )}
    </>
  );
}

/** An unexpected change on a column's shot: the owner marks it intended or sends it to T3 as a regression. */
function UnexpectedBar({ shot }: { shot: Shot }) {
  const ctx = useBoardCtx();
  return (
    <div className="shot-bar shot-bar--unexpected nodrag nopan">
      <Icon name="warning" size={13} />
      <span className="shot-bar__text">Changed unexpectedly</span>
      {ctx.owner && (
        <>
          <button type="button" className="shot-bar__action" onClick={(e) => (e.stopPropagation(), ctx.markIntended(shot, true))}>
            Intended
          </button>
          <button type="button" className="shot-bar__action shot-bar__action--strong" onClick={(e) => (e.stopPropagation(), ctx.markIntended(shot, false))}>
            Send to T3
          </button>
        </>
      )}
    </div>
  );
}

/**
 * The bar over a column's shot. The primary device in the primary role (the flow's health is its runs'): failing,
 * unexpected or stale; other columns and roles: their own unexpected change.
 */
function ShotOverlayBar({ screen, flow, stored }: { screen: BoardScreen; flow: Flow | undefined; stored: string }) {
  const ctx = useBoardCtx();
  if (ctx.readOnly) return null;
  const unexpected = unexpectedOn(screen, stored);
  if (stored !== defaultKey(screen.variants)) return unexpected ? <UnexpectedBar shot={unexpected} /> : null;
  if (screen.badges.includes("failing")) {
    const f = flow?.health.failure;
    return (
      <div className="shot-bar shot-bar--error nodrag nopan">
        <Icon name="error" size={13} />
        <span className="shot-bar__text">{f ? `Failed at step ${f.stepIndex}${f.stepCount ? ` of ${f.stepCount}` : ""}` : "Its flow failed"}</span>
        {ctx.owner && flow && (
          <button type="button" className="shot-bar__action" onClick={(e) => (e.stopPropagation(), ctx.fixFlow(flow))}>
            Fix with T3
          </button>
        )}
      </div>
    );
  }
  if (unexpected) return <UnexpectedBar shot={unexpected} />;
  if (stored ? screenOn(screen, stored)?.stale : screen.badges.includes("stale")) {
    return (
      <div className="shot-bar shot-bar--stale nodrag nopan">
        <Icon name="refresh" size={13} />
        <span className="shot-bar__text">{screen.staleBecause.length ? `${plural(screen.staleBecause.length, "file")} changed` : "Inputs changed"}</span>
        {ctx.owner && ctx.canCapture && (
          <button type="button" className="shot-bar__action" onClick={(e) => (e.stopPropagation(), ctx.recapture({ screenIds: [screen.id] }))}>
            Recapture
          </button>
        )}
      </div>
    );
  }
  return null;
}

/** The card's version pill: the shot's version or try; a page capture (no version) names its branch. */
function shotLabel(ctx: BoardCtx, screen: BoardScreen, shot: Shot | null): string {
  if (shot?.version) return `v${shot.version}`;
  if (shot?.iteration) return `Try ${shot.iteration}`;
  if (shot?.pageId) return ctx.page?.kind === "explore" ? (ctx.page.branch ?? ctx.page.title) : "PR head";
  return screen.versions ? `v${screen.versions}` : "new";
}

/** What a screen card with no shot says: per page kind, and per side on work pages. */
function missingText(ctx: BoardCtx, side: ScreenSide | null): string {
  const page = ctx.page;
  if (side === "before") return `Not on ${ctx.board.project.baseBranch} yet`;
  if (side === "after") return "No after yet";
  if (page && page.kind === "explore" && !page.base) return `Not captured on ${page.branch ?? page.title} yet`;
  return "Not captured yet";
}

/** Work pages: Before | After on the shot, and Compare (the version viewer). */
function SideToggle({ screen, side }: { screen: BoardScreen; side: ScreenSide }) {
  const ctx = useBoardCtx();
  const stop = (e: ReactMouseEvent) => e.stopPropagation();
  const pick = (next: ScreenSide) => (e: ReactMouseEvent) => {
    e.stopPropagation();
    setSide(screen.id, next);
  };
  return (
    <div className="shot-side nodrag nopan" onClick={stop}>
      <div className="shot-side__seg" role="group" aria-label={`${screen.title}: before or after`}>
        <button type="button" className={cx("shot-side__btn", side === "before" && "is-on")} aria-pressed={side === "before"} onClick={pick("before")} disabled={!screen.before} title={screen.before ? `Before: ${ctx.board.project.baseBranch}` : `Not on ${ctx.board.project.baseBranch} yet`}>
          Before
        </button>
        <button type="button" className={cx("shot-side__btn", side === "after" && "is-on")} aria-pressed={side === "after"} onClick={pick("after")} disabled={!screen.current} title={screen.current ? "After: this change" : "No after yet"}>
          After
        </button>
      </div>
      {screen.before && screen.current && (
        <button
          type="button"
          className="shot-side__btn shot-side__compare"
          onClick={(e) => {
            e.stopPropagation();
            ctx.compare(screen);
          }}
          title="Compare before and after"
        >
          <Icon name="split-view" size={12} />
          Compare
        </button>
      )}
    </div>
  );
}

/** Image px per CSS px the cards load (crisp at 100% zoom on a retina screen). */
const CARD_PIXEL_RATIO = Math.min(3, Math.max(2, typeof window === "undefined" ? 2 : window.devicePixelRatio || 1));
const DEVICE_ICON: Record<string, IconName> = { desktop: "monitor", tablet: "tablet", mobile: "phone" };
const px = (n: number): string => `${Math.round(n).toLocaleString()} px`;

function ScreenNodeView({ id, data }: NodeProps<ScreenNodeT>) {
  const ctx = useBoardCtx();
  const { screen, geo, app } = data;
  const chosenSide = useBoardUi((s) => s.sides[id]);
  const mode = useBoardUi((s) => s.mode);
  const arriveAt = useBoardUi((s) => (s.arrive?.id === id ? s.arrive.at : 0));
  const focused = useQueryPick("screen", (v) => v === id);
  // Role variants: the card shows one role (its switcher; the primary by default), each column its device's key in it.
  const pickedRole = useBoardUi((s) => s.roles[id]);
  const variants = screen.variants;
  // Roles with comments pinned on them that are not ticked (or any, once the flow has no variants) stay reachable.
  const strays = ctx.strays.get(id) ?? [];
  const role = shownRole(variants, pickedRole, strays);
  const cardKey = keyOn("", role, variants);
  // Work pages: `before` is the explore page's pick and `current` the after; a card shows one of them.
  const side: ScreenSide | null = ctx.page?.kind === "work" && screen.before !== undefined ? (chosenSide ?? (screen.current || !screen.before ? "after" : "before")) : null;
  const shot: Shot | null = columnShot(screen, cardKey, side);
  const commenting = mode === "comment" && ctx.canComment && !ctx.readOnly;
  const movable = ctx.canMove && !ctx.readOnly && mode === "move";
  const drag = useNodeDrag(id, movable);
  const count = ctx.openCounts.get(id) ?? 0;
  // A thread works on one of this screen's comments: the card gets a thin working border.
  const working = (ctx.pins.get(id) ?? []).some((c) => {
    const t = latestTask(c, ctx.tasks);
    return !!t && BUSY_TASK_STATES.includes(t.state);
  });
  const badges = screen.badges;
  const ring = badges.includes("try-ready") ? "try" : badges.includes("unexpected") ? "unexpected" : badges.includes("failing") ? "error" : badges.includes("uncommitted") ? "uncommitted" : null;
  // Device columns (several devices, or one that is not the app's primary): each names its device.
  const multi = geo.cols.length > 1 || geo.cols[0].stored !== "";
  // The header's pill is the first column's (the primary device's when it is shown).
  const first = geo.cols[0];
  const firstKey = keyOn(first.stored, role, variants);
  const firstShot = firstKey ? (screenOn(screen, firstKey)?.current ?? null) : shot;
  // Work pages: the Before | After toggle sits on the primary device's column, else the first one.
  const toggleCol = geo.cols.find((c) => !c.stored) ?? first;
  const recent = firstShot ? Date.now() - new Date(firstShot.createdAt).getTime() < 3 * 86400_000 && (screenOn(screen, firstKey)?.versions ?? 0) > 1 : false;
  const roles = roleChoices(screen, geo.cols.map((c) => c.stored), ctx.board.roles, strays);
  // A screen shown as one role that is not its flow's own says so, switcher or not.
  const soleRole = !roles.length && variants && variants.primary !== variants.base ? variants.primary : null;

  return (
    <div
      className={cx("screen-node", `screen-node--${geo.frame}`, multi && "screen-node--cols", ring && `screen-node--${ring}`, focused && "is-focus", commenting && "is-commenting", working && "is-working", badges.includes("proposed") && "screen-node--proposed")}
      style={{ width: geo.width, height: geo.height }}
      data-screen={id}
      onContextMenu={(e) => openScreenMenu(e, { slug: ctx.slug, page: ctx.page, screen, shot, side, device: cardKey })}
    >
      {arriveAt > 0 && <span key={arriveAt} className="screen-node__arrive" aria-hidden="true" />}
      <Handles />
      <header className={cx("screen-node__header", movable && "is-draggable", "nopan")} onPointerDown={drag}>
        <div className="screen-node__row">
          <span className="screen-node__title" title={screen.title}>
            {screen.title}
          </span>
          <button
            type="button"
            className={cx("vpill", "nodrag", recent && "vpill--fresh")}
            onClick={(e) => {
              e.stopPropagation();
              ctx.openViewer(id, null, firstKey);
            }}
            aria-label={`${screen.title}: ${plural(screen.versions, "version")}${screen.candidates.length ? `, ${plural(screen.candidates.length, "try", "tries")} to review` : ""}. Open the version viewer`}
            title="Versions and compare"
          >
            <Icon name="history" size={11} stroke={2.2} />
            {firstKey ? columnLabel(screen, firstKey, firstShot) : shotLabel(ctx, screen, shot)}
          </button>
          {count > 0 && (
            <span className="screen-node__count" title={`${plural(count, "open comment")}`}>
              <Icon name="comment" size={11} stroke={2.2} />
              {count}
            </span>
          )}
          {ctx.owner && !ctx.readOnly && <AskButton refs={{ kind: "screen", id }} label={`Ask T3 about ${screen.title}: attach it to a new task`} size="xs" className="screen-node__ask" />}
        </div>
        <div className="screen-node__row screen-node__meta">
          <ScreenBadges screen={screen} />
          {roles.length > 0 && <RoleSwitch screen={screen} choices={roles} role={role ?? OWN_ROLE} compact={geo.width < DESK_NODE_W} />}
          {soleRole && (
            <span className="role-seg role-seg--one" title={`Signed in as ${roleName(soleRole, ctx.board.roles)} (the flow is written as ${roleName(variants?.base ?? "", ctx.board.roles)})`}>
              <span className="role-seg__btn is-on">{roleName(soleRole, ctx.board.roles)}</span>
            </span>
          )}
          {variants?.primaryNoSignIn && (
            <span
              className="role-nosignin"
              title={`${roleName(variants.primaryNoSignIn, ctx.board.roles)} has no email and password saved: captures run as ${roleName(variants.base, ctx.board.roles)} until they are (Capture → Sign-in accounts).`}
            >
              <Icon name="warning" size={10} stroke={2.4} />
              No sign-in: {roleName(variants.primaryNoSignIn, ctx.board.roles)}
            </span>
          )}
          <span className="screen-node__id">{screen.id}</span>
        </div>
      </header>
      <div className={cx("screen-node__body", multi && "screen-node__cols")}>
        {geo.cols.map((col) => (
          <ShotColumn key={col.stored} screen={screen} app={app} col={col} role={role} frame={multi ? "desk" : geo.frame} open={geo.open} side={side} toggle={col === toggleCol} multi={multi} />
        ))}
      </div>
    </div>
  );
}

/** A switcher choice's tooltip: why it is greyed out, no access, or who it is signed in as. */
function choiceTitle(c: RoleChoice): string {
  if (c.why) return c.why;
  if (c.noAccess) return noAccessTitle(c.title);
  if (c.role === OWN_ROLE) return "As the flow signs in";
  return c.stray ? `Signed in as ${c.title} (not ticked: shown for the comments pinned on it)` : `Signed in as ${c.title}`;
}

/**
 * The card's role switcher (decision 9): the ticked roles, primary first, then roles kept for their comments. A
 * role with no shot on the columns shown is greyed out with the reason; a lock marks a role that cannot reach the
 * screen (no access). A narrow card (a phone frame) has no room for a row of buttons: a menu instead.
 */
function RoleSwitch({ screen, choices, role, compact }: { screen: BoardScreen; choices: RoleChoice[]; role: string; compact: boolean }) {
  const label = `${screen.title}: signed in as`;
  if (compact) {
    const on = choices.find((c) => c.role === role);
    return (
      <span className={cx("role-pick nodrag nopan", on?.noAccess && "is-locked")} title={on ? choiceTitle(on) : undefined}>
        {on?.noAccess && <Icon name="lock" size={9} stroke={2.4} />}
        <select aria-label={label} value={role} onChange={(e) => setCardRole(screen.id, e.target.value)} onClick={(e) => e.stopPropagation()}>
          {choices.map((c) => (
            <option key={c.role} value={c.role} disabled={!c.captured && !c.stray && c.role !== role}>
              {c.noAccess ? `${c.title} (no access)` : c.title}
            </option>
          ))}
        </select>
        <Icon name="chevron-down" size={9} stroke={2.4} />
      </span>
    );
  }
  return (
    <div className="role-seg nodrag nopan nowheel" role="group" aria-label={label}>
      {choices.map((c) => {
        const on = c.role === role;
        return (
          <button
            key={c.role}
            type="button"
            className={cx("role-seg__btn", on && "is-on", !c.captured && !c.stray && "is-off")}
            aria-pressed={on}
            disabled={!c.captured && !c.stray && !on}
            title={choiceTitle(c)}
            onClick={(e) => {
              e.stopPropagation();
              setCardRole(screen.id, c.role);
            }}
          >
            {c.noAccess && <Icon name="lock" size={9} stroke={2.4} />}
            {c.title}
          </button>
        );
      })}
    </div>
  );
}

/** A device column's version pill: its shot's version, else how many it has. */
function columnLabel(screen: BoardScreen, stored: string, shot: Shot | null): string {
  if (shot?.version) return `v${shot.version}`;
  if (shot?.iteration) return `Try ${shot.iteration}`;
  const versions = screenOn(screen, stored)?.versions ?? 0;
  return versions ? `v${versions}` : "new";
}

/**
 * One device column of a card: the shot (its fold, or all of it unfolded) in its frame, with the pins,
 * annotations, element overlay and draft pin of comments on that device, and the markers the capture
 * recorded (fold line, cut, scroll containers, hidden elements).
 */
function ShotColumn({ screen, app, col, role, frame, open, side, toggle, multi }: { screen: BoardScreen; app: AppInfo | null; col: ColGeo; role: string | null; frame: Frame; open: boolean; side: ScreenSide | null; toggle: boolean; multi: boolean }) {
  const ctx = useBoardCtx();
  // The column's device in the card's role: what its shot, pins, draft and viewer are stored under.
  const key = keyOn(col.stored, role, screen.variants);
  const mode = useBoardUi((s) => s.mode);
  const unfolded = useBoardUi((s) => !!s.unfolded[screen.id]);
  const draft = useBoardUi((s) => (s.draft && s.draft.kind === "pin" && s.draft.screenId === screen.id && s.draft.device === key ? s.draft : null));
  const tool = useBoardUi((s) => s.tool);
  const ink = useBoardUi((s) => s.ink);
  const stroke = useBoardUi((s) => s.stroke);
  const crumbHover = useBoardUi((s) => (draft ? s.crumbHover : null));
  const [loadedId, setLoadedId] = useState<string | null>(null);
  // The element map (scroll containers, hidden selectors) loads on the first hover, as the element overlay's does.
  const [armed, setArmed] = useState(false);
  const picked = useRef(false);
  const view = screenOn(screen, key);
  // Work pages: every column shows the card's side.
  const shot = columnShot(screen, key, side);
  const loaded = !!shot && loadedId === shot.id;
  const { map } = useShotMap(ctx.slug, shot?.capture ? shot.mapHash : null, armed);
  const flow = ctx.flows.get(screen.flowId);
  const pins = (ctx.pins.get(screen.id) ?? []).filter((c) => (c.device ?? "") === key);
  const selected = useQueryPick("comment", (v) => pins.find((c) => String(c.number) === v)?.number ?? 0);
  const commenting = mode === "comment" && ctx.canComment && !ctx.readOnly;
  const selectedPin = pins.find((c) => c.number === selected) ?? null;
  const label = deviceLabel(col.device);
  // A (role, device) pair with no shot on a card with a role switcher is greyed out with the reason (decision 9).
  const switching = hasRoleSwitch(screen.variants);
  const why = !shot && switching && side !== "before" ? missingWhy(col.stored, role, screen.variants) : null;
  const roleTitle = switching && role ? roleName(role, ctx.board.roles) : null;
  const noAccess = shot?.access === "none" ? noAccessTitle(roleName(roleOfKey(key, screen.variants) ?? "", ctx.board.roles)) : null;
  // Pins, annotations and clicks are in % of the whole shot: the page box is the column's width by the shot's full
  // height at it, top-aligned with the fold. Pins below the fold wait for Show full page.
  const pageRef = useRef<HTMLDivElement>(null);
  const pageH = shot ? pageHeight(col.shot.w, col.shot.h, { w: shot.width, h: shot.height }) : col.pageH;
  const foldPct = (col.shot.h / pageH) * 100;
  const folded = pageH > col.shot.h + 1;
  const shownPins = folded ? pins.filter((c) => c.y <= foldPct) : pins;
  const below = folded ? pins.filter((c) => c.y > foldPct && c.status === "open").length : 0;
  const pageStyle = { height: pageH };
  const stale = key ? !!view?.stale : screen.badges.includes("stale");
  const src = shot ? scaledUrl(shot, { width: col.shot.w, rows: folded ? Math.ceil((col.shot.h * shot.width) / col.shot.w) : null, pixelRatio: CARD_PIXEL_RATIO }) : null;
  // What the capture recorded, in % of the page box.
  const cap = shot?.capture ?? null;
  const pageCss = cap ? shot!.height / cap.dpr : 0;
  const foldLine = cap?.fold && cap.fold < pageCss - 1 ? (cap.fold / pageCss) * 100 : null;
  const hidden = cap?.hidden ?? 0;
  const screensCut = cap?.cut && cap.viewport.h ? Math.round(pageCss / cap.viewport.h) : null;

  // The tool row: a mark tool draws on the shot; Select picks an element (a plain pin where there is no map); Pin pins.
  const mark = commenting && isCommentMark(tool) ? tool : null;
  const picking = commenting && tool === "select" && !!shot?.mapHash;
  const onShotClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    // Nothing to pin on: the pair was never captured.
    if (!commenting || mark || why) return;
    e.stopPropagation();
    // The element overlay already pinned this click to an element.
    if (picked.current) return;
    const r = (pageRef.current ?? e.currentTarget).getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / r.width) * 1000) / 10;
    const y = Math.round(((e.clientY - r.top) / r.height) * 1000) / 10;
    // A draft on this shot moves its pin (and lets go of its element); elsewhere a new pin starts.
    if (draft) patchDraft({ x, y, target: null });
    else ctx.startPin(screen, x, y, { shotId: shot?.id ?? null, device: key });
  };
  const onPick = (x: number, y: number, target: { mapHash: string; element: number }) => {
    picked.current = true;
    setTimeout(() => (picked.current = false), 0);
    // Clicking another element while drafting retargets the draft.
    if (draft) patchDraft({ x, y, target });
    else ctx.startPin(screen, x, y, { shotId: shot?.id ?? null, device: key, target });
  };
  const onMark = (a: Annotation) => {
    if (draft) return patchDraft((d) => ({ annotations: [...d.annotations, a] }));
    const [x, y] = pinForMark(a.kind, a.points);
    if (why) return;
    ctx.startPin(screen, x, y, { shotId: shot?.id ?? null, device: key });
    patchDraft({ annotations: [a] });
  };

  return (
    <div
      className={cx("shot-frame", `shot-frame--${frame}`, why && "shot-frame--off")}
      style={multi ? { width: col.shot.w + 2 } : undefined}
      data-device={key}
      title={why ?? undefined}
      onContextMenu={(e) => openScreenMenu(e, { slug: ctx.slug, page: ctx.page, screen, shot, side, device: key })}
    >
      {multi ? (
        <div className="shot-frame__chrome shot-frame__chrome--device">
          <span className="shot-frame__device" title={cap ? `${label}: ${cap.viewport.w} × ${cap.viewport.h} CSS px at ${cap.dpr}x` : label}>
            <Icon name={DEVICE_ICON[col.device ?? ""] ?? "square"} size={11} />
            {label}
          </span>
          <button
            type="button"
            className="shot-frame__v nodrag"
            onClick={(e) => {
              e.stopPropagation();
              ctx.openViewer(screen.id, null, key);
            }}
            title={`${label}${roleTitle ? ` as ${roleTitle}` : ""}: versions and compare`}
          >
            {columnLabel(screen, key, shot)}
          </button>
        </div>
      ) : (
        frame === "desk" && (
          <div className="shot-frame__chrome" aria-hidden="true">
            <span className="shot-frame__lights">
              <i />
              <i />
              <i />
            </span>
            {screen.route && <span className="shot-frame__url">{screen.route}</span>}
          </div>
        )
      )}
      <div
        className={cx("shot-frame__viewport", !loaded && "is-loading", commenting && !mark && "is-crosshair", col.folds && "has-fold", open && "is-open")}
        style={{ height: col.shot.h }}
        onClick={onShotClick}
        onPointerEnter={() => setArmed(true)}
      >
        <div className="shot-frame__clip">
          {shot && src ? (
            <img
              key={shot.id}
              src={src}
              alt={`${screen.title} (${app?.title ?? screen.app}${label ? `, ${label}` : ""}${roleTitle ? `, as ${roleTitle}` : ""})`}
              width={col.natural.w}
              height={col.natural.h}
              loading="lazy"
              decoding="async"
              draggable={false}
              onLoad={() => setLoadedId(shot.id)}
              className={cx("shot-frame__img", loaded && "is-loaded")}
            />
          ) : (
            <div className="shot-frame__missing">
              <Icon name="image" size={22} />
              <span>{why === OTHER_DEVICES ? why : col.stored && side !== "before" ? `Not captured on ${label.toLowerCase()} yet` : missingText(ctx, side)}</span>
            </div>
          )}
          {stale && side !== "before" && <div className="shot-frame__stale" aria-hidden="true" />}
          {/* Annotations of open comments; the selected one is drawn on top at full strength. Markers of the capture. */}
          <div className="shot-frame__page" style={pageStyle}>
            {foldLine !== null && (
              <div className="shot-mark shot-mark--fold" style={{ top: `${foldLine}%` }} title="The first screen ends here: fixed elements show above this line only">
                <span>First screen</span>
              </div>
            )}
            {cap?.cut && !folded && (
              <div className="shot-mark shot-mark--cut" title={`The page is ${px(cap.cut)} tall: the capture stops at ${screensCut ?? "the"} screens`}>
                <span>Cut here · page goes on to {px(cap.cut)}</span>
              </div>
            )}
            {map && <ScrollMarks map={map} />}
            {pins.map((c) =>
              c.annotations.length && c.status === "open" ? <Annotations key={`a${c.id}`} items={c.annotations} w={col.shot.w} h={pageH} dim={!!selectedPin && selectedPin.id !== c.id} /> : null,
            )}
            {draft && draft.annotations.length > 0 && <Annotations items={draft.annotations} w={col.shot.w} h={pageH} />}
          </div>
        </div>
        {picking && shot && (
          <ElementOverlay
            slug={ctx.slug}
            shot={shot}
            mode="comment"
            onPick={(_target, x, y, ref) => onPick(x, y, ref)}
            onCode={ctx.owner ? openElementCode : null}
            selected={draft?.target && draft.target.mapHash === shot.mapHash ? draft.target.element : null}
            highlight={crumbHover !== null ? [crumbHover] : null}
          />
        )}
        {mark && <AnnotateSurface tool={mark} color={ink} stroke={stroke} w={col.shot.w} h={pageH} onMark={onMark} />}
        <div ref={pageRef} className="shot-frame__page" style={pageStyle}>
          {shownPins.map((c) => {
            const task = latestTask(c, ctx.tasks);
            const old = !!(c.shotId && shot && c.shotId !== shot.id && (view?.versions ?? 0) > 1);
            return <Pin key={c.id} comment={c} state={pinState(c, task)} selected={selectedPin?.id === c.id} old={old} unread={isUnread(c)} onClick={() => ctx.openThread(c)} />;
          })}
          {draft && <Pin comment={{ id: "draft", number: 0, x: draft.x, y: Math.min(draft.y, foldPct), text: draft.text }} state="default" draft selected />}
        </div>
        {hidden > 0 && (
          <span className={cx("shot-chip", side && toggle && "shot-chip--low")} title={hiddenTitle(hidden, map)}>
            <Icon name="eye-off" size={11} />
            {hidden} hidden
          </span>
        )}
        {col.folds && (!open || unfolded) && (
          <button
            type="button"
            className={cx("shot-fold", "nodrag", "nopan", open && "shot-fold--open")}
            onClick={(e) => {
              e.stopPropagation();
              setUnfolded(screen.id, !open);
            }}
            aria-expanded={open}
            title={open ? "Show the first screens only" : `Show the whole capture (${px(pageCss || (shot?.height ?? 0))})`}
          >
            <Icon name={open ? "chevron-up" : "chevron-down"} size={12} stroke={2.2} />
            {open ? "Fold" : "Show full page"}
            {!open && below > 0 && <span className="shot-fold__below">{plural(below, "comment")} below</span>}
            {!open && cap?.cut && <span className="shot-fold__below">cut at {screensCut} screens</span>}
          </button>
        )}
        {noAccess && (
          <span className={cx("shot-chip", "shot-chip--access", side && toggle && "shot-chip--low")} title={noAccess}>
            <Icon name="lock" size={11} />
            No access
          </span>
        )}
        {side && toggle && <SideToggle screen={screen} side={side} />}
        {side !== "before" && <ShotOverlayBar screen={screen} flow={flow} stored={key} />}
      </div>
    </div>
  );
}

/** "3 elements hidden in this capture: …selectors". */
function hiddenTitle(count: number, map: ElementMap | null): string {
  const head = `${plural(count, "element")} hidden in this capture (dev overlays, capture.hide, Hide in captures)`;
  const selectors = map?.hidden?.selectors ?? [];
  return selectors.length ? `${head}:\n${selectors.join("\n")}` : head;
}

/** Scroll containers that hold more than the capture shows: "scrolls ↓ 2,140 px", at the container's bottom right. */
function ScrollMarks({ map }: { map: ElementMap }) {
  const pw = Math.max(1, map.page.w);
  const ph = Math.max(1, map.page.h);
  return (
    <>
      {(map.scrollers ?? []).map((s, i) => {
        const [x, y, w, h] = s.box;
        const more = [s.down > 0 ? `↓ ${px(s.down)}` : null, s.right > 0 ? `→ ${px(s.right)}` : null].filter(Boolean).join(" · ");
        return (
          <div key={i} className="shot-mark shot-mark--scroll" style={{ left: `${(x / pw) * 100}%`, top: `${(y / ph) * 100}%`, width: `${(w / pw) * 100}%`, height: `${(h / ph) * 100}%` }} title={`${s.selector} scrolls ${more} more: the capture shows it as it was seen`}>
            <span>scrolls {more}</span>
          </div>
        );
      })}
    </>
  );
}

export const ScreenNodeComponent = scoped(ScreenNodeView, (ctx, { id, data }) => [
  ctx.flows.get(data.screen.flowId),
  ctx.openCounts.get(id),
  ctx.strays.get(id)?.join("\n"),
  ctx.designChanged.has(id),
  ...(ctx.pins.get(id) ?? []).flatMap((c) => commentParts(ctx, c)),
]);

// ---------------------------------------------------------------- lane

const RUNNER_ICON: Record<string, IconName> = { maestro: "phone", playwright: "globe", custom: "terminal" };

function LaneHealth({ flow }: { flow: Flow }) {
  const ctx = useBoardCtx();
  const run = ctx.runsByFlow.get(flow.id);
  const h = flow.health;
  if (run && (run.status === "running" || run.status === "preparing" || run.status === "leasing")) {
    const p = run.progress;
    return (
      <Badge tone="agent" live>
        {run.status === "running" && p.stepCount ? `Running step ${p.stepIndex} of ${p.stepCount}` : "Capturing…"}
      </Badge>
    );
  }
  if (run?.status === "queued") return <Badge tone="stale" icon="clock">Capture queued</Badge>;
  if (flow.quarantined) return <Badge tone="stale" icon="flag">Quarantined</Badge>;
  if (h.needsSignIn) {
    return (
      <Badge tone="needs" icon="users" title={h.needsSignIn.message}>
        Needs sign-in · {h.needsSignIn.roles.join(", ")}
      </Badge>
    );
  }
  if (h.lastStatus === "failed" && h.failure) {
    return (
      <Badge tone="error" icon="error" title={h.failure.message}>
        Failing at step {h.failure.stepIndex}
        {h.failure.stepCount ? ` of ${h.failure.stepCount}` : ""}
      </Badge>
    );
  }
  if (h.flaky) return <Badge tone="stale" icon="zap">Flaky{h.passRate !== null ? ` · ${Math.round(h.passRate * 100)}% pass` : ""}</Badge>;
  if (h.passRate === null) return <Badge tone="neutral">Not run yet</Badge>;
  return (
    <Badge tone={h.passRate >= 0.9 ? "done" : "needs"} icon="check">
      Passing · {Math.round(h.passRate * 100)}%
    </Badge>
  );
}

function LaneNodeView({ data }: NodeProps<LaneNodeT>) {
  const ctx = useBoardCtx();
  const { lane, width, height, app } = data;
  const flow = lane.flow;
  const proposer = flow.proposedBy ? ctx.tasks[flow.proposedBy] : null;
  const failure = flow.health.lastStatus === "failed" && !flow.health.needsSignIn ? flow.health.failure : null;
  const items: MenuItem[] = [
    { id: "ask", label: "Ask T3 about this flow", icon: "sparkle", hint: "Attach to a thread", onSelect: () => attachToAsk({ kind: "flow", id: flow.id }) },
    { id: "recapture", label: "Recapture this flow", icon: "refresh", disabled: !ctx.canCapture, onSelect: () => ctx.recapture({ flowIds: [flow.id] }) },
    { id: "fix", label: "Fix with T3", icon: "wand", disabled: !failure, onSelect: () => ctx.fixFlow(flow) },
    { id: "quarantine", label: flow.quarantined ? "Take out of quarantine" : "Quarantine (don't block on it)", icon: "flag", onSelect: () => ctx.quarantine(flow, !flow.quarantined) },
  ];
  // A journey flow takes several screens: a task can rewrite it as one flow per screen (not a proposed or removed one).
  // Screens other flows target already get no new flow, so it takes two that none targets (the server's rule too).
  if (!flow.proposedBy && !flow.removedAt && splitCount(splitPlan(flow, ctx.flows.values())) >= 2) items.splice(3, 0, { id: "split", label: "Split into per-screen flows", icon: "split-view", hint: "A thread rewrites it, one flow per screen", onSelect: () => ctx.splitFlow(flow) });
  const duplicateOf = flow.duplicateOf ? (ctx.flows.get(flow.duplicateOf)?.name ?? flow.duplicateOf) : null;
  return (
    <div className={cx("lane", flow.proposedBy && "lane--proposed", flow.removedAt && "lane--removed")} style={{ width, height }}>
      <div className="lane__head">
        <div className="lane__eyebrow">
          <Icon name={RUNNER_ICON[app.runner] ?? "file"} size={12} />
          <span className="lane__path" title={flow.path}>
            {flow.path}
          </span>
        </div>
        <h3 className="lane__title">{flow.name}</h3>
        <div className="lane__chips">
          {flow.proposedBy ? (
            <Badge tone="agent" icon="sparkle">
              Proposed{proposer ? ` by Thread #${proposer.number}` : ""}
            </Badge>
          ) : flow.removedAt ? (
            <Badge tone="stale" icon="trash">
              Flow file removed
            </Badge>
          ) : (
            <LaneHealth flow={flow} />
          )}
          {duplicateOf && (
            <Badge tone="stale" icon="copy" title={`“${duplicateOf}” targets the same screen and was registered first: it owns the screen, so this flow's screenshot only proves the way there.`}>
              Duplicate target
            </Badge>
          )}
          {data.narrowed > 0 && <span className="lane__narrowed">+{data.narrowed} hidden</span>}
        </div>
        {failure && !flow.quarantined && (
          <div className="lane__failure">
            {failure.imageUrl ? <img src={failure.imageUrl} alt="Maestro's screenshot at the failing step" className="lane__failure-img" loading="lazy" decoding="async" /> : <span className="lane__failure-img lane__failure-img--none"><Icon name="image" size={14} /></span>}
            <span className="lane__failure-text">
              <code>{truncate(failure.step, 40)}</code>
              <span>{truncate(failure.message, 90)}</span>
              {failure.since && <span className="lane__since">since {failure.since}</span>}
            </span>
          </div>
        )}
        {proposer && (
          <a
            className="lane__review nodrag nopan"
            href={paths.task(ctx.slug, proposer.number)}
            onClick={(e) => {
              e.preventDefault();
              navigate(paths.task(ctx.slug, proposer.number));
            }}
          >
            Review thread #{proposer.number}
            <Icon name="arrow-right" size={13} />
          </a>
        )}
        {ctx.owner && !ctx.readOnly && !flow.proposedBy && !flow.removedAt && (
          <div className="lane__actions nodrag nopan">
            {flow.health.needsSignIn && (
              <Button size="sm" variant="secondary" icon="users" onClick={() => ctx.openAccounts()} title={flow.health.needsSignIn.message}>
                Add sign-in
              </Button>
            )}
            {failure && !flow.quarantined && (
              <Button size="sm" variant="secondary" icon="wand" onClick={() => ctx.fixFlow(flow)}>
                Fix with T3
              </Button>
            )}
            <Menu
              label={`${flow.name} actions`}
              placement="bottom-start"
              items={items}
              trigger={(p) => (
                <button {...p} type="button" className="lane__more" aria-label={`More actions for ${flow.name}`}>
                  <Icon name="more" size={16} />
                </button>
              )}
            />
          </div>
        )}
      </div>
    </div>
  );
}

export const LaneNodeComponent = scoped(LaneNodeView, (ctx, { data }) => [ctx.flows, ctx.runsByFlow.get(data.lane.flow.id), data.lane.flow.proposedBy ? ctx.tasks[data.lane.flow.proposedBy] : null]);

// ---------------------------------------------------------------- section band

const PLATFORM_LABEL: Record<string, string> = { ios: "iOS", android: "Android", web: "Web" };
const PLATFORM_ICON: Record<string, IconName> = { ios: "phone", android: "phone", web: "monitor" };

function SectionNodeView({ data }: NodeProps<SectionNodeT>) {
  const ctx = useBoardCtx();
  const { app, hidden, screens, flows, width } = data;
  // Explore pages (owner): hide the app on this page for everyone, or move an issue/PR app to a work page.
  const menu: MenuItem[] =
    ctx.owner && !ctx.readOnly && ctx.page?.kind === "explore"
      ? [
          ...(WORK_APP.test(app.id) ? [{ id: "move", label: "Move to Issues & PRs", icon: "pull-request", hint: "Its own page; hidden here", onSelect: () => ctx.moveToWork(app) } satisfies MenuItem] : []),
          { id: "hide", label: `Hide on ${ctx.page.title}`, icon: "eye-off", hint: "For everyone; show it again from the page's sections", onSelect: () => ctx.hideApp(app.id, true) },
        ]
      : [];
  return (
    <div className={cx("section-band", hidden && "section-band--hidden")} style={{ width }}>
      <div className="section-band__text">
        <div className="section-band__eyebrow">
          <Icon name={PLATFORM_ICON[app.platform] ?? "monitor"} size={13} />
          {PLATFORM_LABEL[app.platform] ?? app.platform} · {app.runner === "maestro" ? "Maestro" : app.runner === "playwright" ? "Playwright" : "Custom runner"}
        </div>
        <h2 className="section-band__title">{app.title}</h2>
        <div className="section-band__sub">
          {plural(flows, "flow")} · {plural(screens, "screen")}
          {hidden ? " · hidden" : data.dimmed ? ` · ${data.dimmed} not affected` : ""}
        </div>
      </div>
      <div className="section-band__actions nodrag nopan">
        {ctx.owner && !ctx.readOnly && <AskButton refs={{ kind: "section", id: app.id }} label={`Ask T3 about ${app.title}: attach the section to a new task`} text="Ask T3" />}
        {ctx.owner && !ctx.readOnly && ctx.canCapture && !hidden && (
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => ctx.recapture({ app: app.id })}>
            Capture {app.title}
          </Button>
        )}
        <Button size="sm" variant="secondary" icon={hidden ? "eye" : "eye-off"} onClick={() => toggleSection(app.id)}>
          {hidden ? "Show section" : "Hide section"}
        </Button>
        {menu.length > 0 && (
          <Menu
            label={`${app.title} actions`}
            placement="bottom-end"
            width={320}
            items={menu}
            trigger={(p) => (
              <button {...p} type="button" className="lane__more" aria-label={`More actions for ${app.title}`}>
                <Icon name="more" size={16} />
              </button>
            )}
          />
        )}
      </div>
    </div>
  );
}

export const SectionNodeComponent = scoped(SectionNodeView, () => []);

// ---------------------------------------------------------------- sticky note

function NoteNodeView({ id, data }: NodeProps<NoteNodeT>) {
  if (data.draft) return <DraftNote text={data.comment.text} author={data.comment.author.name} />;
  return <SavedNote id={id} data={data} />;
}

function DraftNote({ text, author }: { text: string; author: string }) {
  return (
    <div className="note note--draft" aria-hidden="true">
      <div className="note__text">{text.trim() ? text : <span className="note__placeholder">New note…</span>}</div>
      <div className="note__meta">{author} · writing</div>
    </div>
  );
}

function SavedNote({ id, data }: { id: string; data: NoteNodeT["data"] }) {
  const ctx = useBoardCtx();
  const c = data.comment;
  const task = latestTask(c, ctx.tasks);
  const state = pinState(c, task);
  const selected = useQueryPick("comment", (v) => Number(v ?? 0) === c.number);
  const drag = useNodeDrag(id, ctx.owner && !ctx.readOnly, () => ctx.openThread(c));
  return (
    <div
      role="button"
      tabIndex={0}
      className={cx("note", `note--${state}`, selected && "is-selected", ctx.owner && "is-draggable", "nopan")}
      onPointerDown={ctx.owner ? drag : undefined}
      onClick={ctx.owner ? undefined : () => ctx.openThread(c)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          ctx.openThread(c);
        }
      }}
      aria-label={`Board note #${c.number}: ${truncate(c.text, 80)}`}
    >
      <div className="note__text">
        <b>#{c.number || "…"}</b> <RichText text={c.text} clamp={7} />
      </div>
      <div className="note__meta">
        {c.author.name}
        {c.replies.length > 0 && ` · ${plural(c.replies.length, "reply", "replies")}`}
        {state === "pending" && " · waiting for approval"}
        {state === "resolved" && " · resolved"}
      </div>
    </div>
  );
}

export const NoteNodeComponent = scoped(NoteNodeView, (ctx, { data }) => (data.draft ? [] : [...commentParts(ctx, data.comment), ...textParts(ctx, data.comment.text)]));

// ---------------------------------------------------------------- edge

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function StepEdgeView({ source, target, data }: EdgeProps<StepEdgeT>) {
  const s = useInternalNode(source);
  const t = useInternalNode(target);
  if (!s || !t) return null;
  const a: Box = { ...s.internals.positionAbsolute, w: s.measured.width ?? s.width ?? 0, h: s.measured.height ?? s.height ?? 0 };
  const b: Box = { ...t.internals.positionAbsolute, w: t.measured.width ?? t.width ?? 0, h: t.measured.height ?? t.height ?? 0 };
  const acx = a.x + a.w / 2;
  const acy = a.y + a.h / 2;
  const bcx = b.x + b.w / 2;
  const bcy = b.y + b.h / 2;
  const dx = bcx - acx;
  const dy = bcy - acy;
  const cross = !!data?.cross;
  const horizontal = !cross && Math.abs(dx) > 0.6 * Math.abs(dy);
  let p0: [number, number];
  let p3: [number, number];
  let c1: [number, number];
  let c2: [number, number];
  if (horizontal) {
    const right = dx > 0;
    p0 = [right ? a.x + a.w : a.x, acy];
    p3 = [right ? b.x : b.x + b.w, bcy];
    const arm = Math.max(40, Math.abs(p3[0] - p0[0]) / 2) * (right ? 1 : -1);
    c1 = [p0[0] + arm, p0[1]];
    c2 = [p3[0] - arm, p3[1]];
  } else {
    const down = dy > 0;
    p0 = [acx, down ? a.y + a.h : a.y];
    p3 = [bcx, down ? b.y : b.y + b.h];
    const arm = Math.max(50, Math.abs(p3[1] - p0[1]) / 2) * (down ? 1 : -1);
    c1 = [p0[0], p0[1] + arm];
    c2 = [p3[0], p3[1] - arm];
  }
  // Leave room for the arrowhead.
  const ang = Math.atan2(p3[1] - c2[1], p3[0] - c2[0]);
  const head = 11;
  const end: [number, number] = [p3[0] - Math.cos(ang) * head * 0.6, p3[1] - Math.sin(ang) * head * 0.6];
  const d = `M${p0[0]},${p0[1]} C${c1[0]},${c1[1]} ${c2[0]},${c2[1]} ${end[0]},${end[1]}`;
  const h1: [number, number] = [p3[0] - head * Math.cos(ang - 0.42), p3[1] - head * Math.sin(ang - 0.42)];
  const h2: [number, number] = [p3[0] - head * Math.cos(ang + 0.42), p3[1] - head * Math.sin(ang + 0.42)];
  const mx = (p0[0] + 3 * c1[0] + 3 * c2[0] + p3[0]) / 8;
  const my = (p0[1] + 3 * c1[1] + 3 * c2[1] + p3[1]) / 8;
  const label = data?.label ? truncate(data.label, horizontal ? 22 : 30) : null;
  return (
    <g className={cx("step-edge", cross && "step-edge--cross")}>
      <path d={d} className="step-edge__path" fill="none" />
      <polygon points={`${p3[0]},${p3[1]} ${h1[0]},${h1[1]} ${h2[0]},${h2[1]}`} className="step-edge__head" />
      {label && (
        <text x={mx} y={horizontal ? my - 10 : my} className="step-edge__label" textAnchor="middle">
          <title>{data?.label}</title>
          {label}
        </text>
      )}
    </g>
  );
}

export const StepEdgeComponent = memo(StepEdgeView);

export const nodeTypes = { screen: ScreenNodeComponent, lane: LaneNodeComponent, section: SectionNodeComponent, note: NoteNodeComponent, band: BandNodeComponent, frontier: FrontierNodeComponent, item: ItemNodeComponent, annotation: AnnotationNodeComponent };
export const edgeTypes = { step: StepEdgeComponent };
