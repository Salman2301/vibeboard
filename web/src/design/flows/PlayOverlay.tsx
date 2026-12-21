// Play (docs/plans/design-canvas.md, "Play"): the frames as a clickable prototype, full screen on a device bezel (an
// iPhone with its island, an Android phone with its camera dot, a tablet, or browser chrome for the web). It starts at
// the frame it was opened on; tapping an element with a prototype link goes to that frame with the link's transition
// (push, modal, fade, none) and "back" links return. A tap elsewhere flashes the tappable areas. ← → step through
// the frames in canvas order, Backspace goes back, Esc leaves. Frames render with the canvas's own renderer.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { designDevice, walkNodes, type DesignFrame, type DesignLink } from "../../../../src/shared/design";
import { Button, IconButton, Menu, Portal, cx, useFocusTrap, useLayer, usePrefersReducedMotion, useScrollLock, type MenuItem } from "../../ui";
import { framesInOrder, useDesign } from "../store";
import { FrameRender } from "./FrameRender";

type BezelKind = "ios" | "android" | "tablet" | "browser" | "plain";

interface Bezel {
  kind: BezelKind;
  /** Space around the screen. */
  pad: number;
  /** Browser chrome above the screen. */
  chrome: number;
  /** Screen corner radius. */
  radius: number;
  /** iPhones with a Dynamic Island. */
  island: boolean;
}

/** The bezel a frame plays in: from its device preset, else from its platform and size. */
export function bezelOf(frame: DesignFrame): Bezel {
  const dev = designDevice(frame.device);
  const kind = dev?.kind ?? (frame.platform === "web" ? (frame.width < 600 ? "phone" : "desktop") : frame.width < 600 ? "phone" : "tablet");
  if (kind === "desktop" || (frame.platform === "web" && kind === "tablet")) return { kind: "browser", pad: 0, chrome: 38, radius: 0, island: false };
  if (kind === "tablet") return { kind: "tablet", pad: 18, chrome: 0, radius: dev?.radius ?? 18, island: false };
  if (frame.platform === "ios") return { kind: "ios", pad: 12, chrome: 0, radius: dev?.radius ?? 44, island: (dev?.safeTop ?? 0) >= 50 };
  return { kind: "android", pad: 10, chrome: 0, radius: dev?.radius ?? 36, island: false };
}

interface Entry {
  id: string;
  /** How this frame was entered (Back leaves it the same way, reversed). */
  transition: DesignLink["transition"];
}

interface Anim {
  seq: number;
  from: string;
  transition: DesignLink["transition"];
  back: boolean;
}

/** node id → its link, for one frame (memoized per tree). */
const linkCache = new WeakMap<object, Map<string, DesignLink>>();
function linksOf(frame: DesignFrame): Map<string, DesignLink> {
  let m = linkCache.get(frame.root);
  if (!m) {
    m = new Map();
    for (const { node } of walkNodes(frame.root)) if (node.link && !node.hidden) m.set(node.id, node.link);
    linkCache.set(frame.root, m);
  }
  return m;
}

const DURATION = 340;
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

export function PlayOverlay({ frameId, onClose }: { frameId: string; onClose: () => void }) {
  const frames = useDesign((s) => s.frames);
  const order = useDesign((s) => s.order);
  const playable = useMemo(() => framesInOrder({ frames, order }).filter((f) => f.kind !== "note"), [frames, order]);
  const [stack, setStack] = useState<Entry[]>(() => [{ id: frameId, transition: "none" }]);
  const [anim, setAnim] = useState<Anim | null>(null);
  const [hot, setHot] = useState<{ x: number; y: number; w: number; h: number }[] | null>(null);
  const [view, setView] = useState({ w: window.innerWidth, h: window.innerHeight });
  const reduce = usePrefersReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const curRef = useRef<HTMLDivElement>(null);
  const prevRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  useLayer(true, { modal: true, onEscape: onClose });
  useFocusTrap(rootRef, true);
  useScrollLock(true);

  useEffect(() => {
    const onResize = () => setView({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // The frame shown: the top of the stack, or (deleted meanwhile) the first playable one.
  const top = stack[stack.length - 1]!;
  const current: DesignFrame | undefined = frames[top.id] ?? playable[0];
  const prev = anim ? frames[anim.from] : undefined;

  useEffect(() => {
    if (!current) onClose();
  }, [current, onClose]);

  const go = useCallback(
    (to: string, transition: DesignLink["transition"]) => {
      if (!current || to === current.id || !frames[to]) return;
      const t = reduce ? "none" : transition;
      setStack((s) => [...s, { id: to, transition }]);
      setAnim(t === "none" ? null : { seq: ++seq.current, from: current.id, transition: t, back: false });
      setHot(null);
    },
    [current, frames, reduce],
  );

  const back = useCallback(() => {
    if (stack.length < 2 || !current) return;
    const leaving = stack[stack.length - 1]!;
    const t = reduce ? "none" : leaving.transition;
    setStack((s) => s.slice(0, -1));
    setAnim(t === "none" ? null : { seq: ++seq.current, from: current.id, transition: t, back: true });
    setHot(null);
  }, [stack, current, reduce]);

  /** Jump to a frame (picker, arrows): a fresh history, no transition. */
  const jump = useCallback((id: string) => {
    setStack([{ id, transition: "none" }]);
    setAnim(null);
    setHot(null);
  }, []);

  const step = useCallback(
    (dir: 1 | -1) => {
      if (!current || playable.length < 2) return;
      const i = playable.findIndex((f) => f.id === current.id);
      const next = playable[(i + dir + playable.length) % playable.length];
      if (next) jump(next.id);
    },
    [current, playable, jump],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") (e.preventDefault(), step(1));
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") (e.preventDefault(), step(-1));
      else if (e.key === "Backspace") (e.preventDefault(), back());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, back]);

  // Transitions: the entering and the leaving layer animate together, then the leaving one goes away.
  useLayoutEffect(() => {
    if (!anim) return;
    const cur = curRef.current;
    const old = prevRef.current;
    if (!cur || !old) return;
    const o: KeyframeAnimationOptions = { duration: DURATION, easing: EASE, fill: "both" };
    const runs: Animation[] = [];
    const { transition, back: isBack } = anim;
    if (transition === "push") {
      if (!isBack) {
        runs.push(cur.animate([{ transform: "translateX(100%)" }, { transform: "translateX(0)" }], o));
        runs.push(old.animate([{ transform: "translateX(0)", filter: "brightness(1)" }, { transform: "translateX(-28%)", filter: "brightness(0.85)" }], o));
      } else {
        runs.push(cur.animate([{ transform: "translateX(-28%)", filter: "brightness(0.85)" }, { transform: "translateX(0)", filter: "brightness(1)" }], o));
        runs.push(old.animate([{ transform: "translateX(0)" }, { transform: "translateX(100%)" }], o));
      }
    } else if (transition === "modal") {
      if (!isBack) runs.push(cur.animate([{ transform: "translateY(100%)" }, { transform: "translateY(0)" }], o));
      else runs.push(old.animate([{ transform: "translateY(0)" }, { transform: "translateY(100%)" }], o));
    } else {
      if (!isBack) runs.push(cur.animate([{ opacity: 0 }, { opacity: 1 }], { ...o, duration: 240, easing: "ease" }));
      else runs.push(old.animate([{ opacity: 1 }, { opacity: 0 }], { ...o, duration: 240, easing: "ease" }));
    }
    const mine = anim.seq;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      setAnim((a) => (a && a.seq === mine ? null : a));
    };
    void Promise.all(runs.map((r) => r.finished)).then(finish, finish);
    return () => {
      for (const r of runs) r.cancel();
    };
  }, [anim]);

  const linkAt = (target: EventTarget | null): DesignLink | null => {
    if (!current) return null;
    const links = linksOf(current);
    let el = target instanceof Element ? target : null;
    const layer = curRef.current;
    while (el && layer && el !== layer && layer.contains(el)) {
      const nid = el.getAttribute("data-nid");
      const link = nid ? links.get(nid) : undefined;
      if (link) return link;
      el = el.parentElement;
    }
    return null;
  };

  const flashHotspots = (scale: number) => {
    const layer = curRef.current;
    if (!layer || !current) return;
    const base = layer.getBoundingClientRect();
    const rects: { x: number; y: number; w: number; h: number }[] = [];
    for (const id of linksOf(current).keys()) {
      const el = layer.querySelector(`[data-nid="${CSS.escape(id)}"]`);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      rects.push({ x: (r.left - base.left) / scale, y: (r.top - base.top) / scale, w: r.width / scale, h: r.height / scale });
    }
    setHot(rects);
  };

  useEffect(() => {
    if (!hot) return;
    const t = setTimeout(() => setHot(null), 700);
    return () => clearTimeout(t);
  }, [hot]);

  if (!current) return null;

  const bezel = bezelOf(current);
  const bw = current.width + bezel.pad * 2;
  const bh = current.height + bezel.pad * 2 + bezel.chrome;
  const phone = view.w <= 760;
  const availW = view.w - (phone ? 16 : 96);
  const availH = view.h - (phone ? 56 + 16 : 56 + 64);
  const scale = Math.max(0.05, Math.min(1, availW / bw, availH / bh));

  const onClick = (e: ReactMouseEvent) => {
    if (anim) return;
    const link = linkAt(e.target);
    if (!link) return flashHotspots(scale);
    if (link.to === "back") return stack.length > 1 ? back() : flashHotspots(scale);
    if (frames[link.to]) go(link.to, link.transition);
    else flashHotspots(scale);
  };
  const onMove = (e: ReactPointerEvent) => {
    const el = screenRef.current;
    if (el) el.style.cursor = linkAt(e.target) ? "pointer" : "default";
  };

  const index = playable.findIndex((f) => f.id === current.id);
  const items: MenuItem[] = playable.map((f) => ({ id: f.id, label: f.name, hint: f.start ? "Start" : undefined, checked: f.id === current.id, onSelect: () => jump(f.id) }));
  const route = current.route || `/${current.screenId}`;

  return (
    <Portal>
      <div ref={rootRef} className="dz-play" role="dialog" aria-modal="true" aria-label={`Play: ${current.name}`} data-layer="">
        <header className="dz-play__bar">
          <div className="dz-play__left">
            <Menu
              label="Frames"
              placement="bottom-start"
              width={260}
              items={items}
              trigger={(p, { open }) => (
                <button {...p} type="button" className={cx("dz-play__picker", open && "is-pressed")}>
                  <span className="dz-play__name">{current.name}</span>
                  {index >= 0 && playable.length > 1 && <span className="dz-play__count">{index + 1} / {playable.length}</span>}
                </button>
              )}
            />
          </div>
          <div className="dz-play__right">
            <IconButton icon="chevron-left" label="Back" shortcut="backspace" size="sm" disabled={stack.length < 2} onClick={back} />
            <IconButton icon="refresh" label="Restart" size="sm" disabled={stack.length < 2 && current.id === frameId} onClick={() => jump(frames[frameId] ? frameId : current.id)} />
            <Button size="sm" variant="secondary" icon="x" onClick={onClose} data-autofocus>
              Close
            </Button>
          </div>
        </header>
        <div className="dz-play__stage">
          <div className="dz-play__fit" style={{ width: bw * scale, height: bh * scale }}>
            <div className={cx("dz-bezel", `dz-bezel--${bezel.kind}`)} style={{ width: bw, height: bh, padding: bezel.pad, paddingTop: bezel.pad + bezel.chrome, borderRadius: bezel.kind === "browser" ? 10 : bezel.radius + bezel.pad, transform: `scale(${scale})` }}>
              {bezel.kind === "browser" && (
                <div className="dz-bezel__chrome" style={{ height: bezel.chrome }} aria-hidden="true">
                  <span className="dz-bezel__dots">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="dz-bezel__url">{route}</span>
                </div>
              )}
              <div
                ref={screenRef}
                className="dz-bezel__screen"
                style={{ width: current.width, height: current.height, borderRadius: bezel.kind === "browser" ? "0 0 10px 10px" : bezel.radius }}
                onClick={onClick}
                onPointerMove={onMove}
              >
                {prev && anim && (
                  <div ref={prevRef} className={cx("dz-play__layer", anim.back && "is-above")} key={`p-${prev.id}-${anim.seq}`}>
                    <FrameRender frame={prev} />
                  </div>
                )}
                <div ref={curRef} className={cx("dz-play__layer", anim && !anim.back && "is-above")} key={`c-${current.id}`}>
                  <FrameRender frame={current} />
                </div>
                {hot && (
                  <div className="dz-play__hots" aria-hidden="true">
                    {hot.map((r, i) => (
                      <span key={i} className="dz-play__hot" style={{ left: r.x, top: r.y, width: r.w, height: r.h }} />
                    ))}
                  </div>
                )}
                {bezel.island && <span className="dz-bezel__island" aria-hidden="true" />}
                {bezel.kind === "android" && <span className="dz-bezel__camera" aria-hidden="true" />}
                {(bezel.kind === "ios" || bezel.kind === "android") && <span className="dz-bezel__home" aria-hidden="true" />}
              </div>
            </div>
          </div>
        </div>
        {!phone && <p className="dz-play__hint">Click a link to follow it. ← → step through frames. Esc closes.</p>}
      </div>
    </Portal>
  );
}
