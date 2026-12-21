// Compare (docs/plans/design-canvas.md, "Frame status"): the design next to the screen the build captured, full screen.
// Side by side, as an onion skin (the shot over the design, with an opacity slider), or as a difference (identical
// pixels go black). The shot is the try of the frame's build while it waits for review, else the board's current shot
// on the device matching the frame, scaled to the frame's width so the two line up. No shot yet: says how to get one.
import { useEffect, useMemo, useRef, useState } from "react";
import { scaledUrl } from "../../board/shotImage";
import { navigate, paths } from "../../router";
import { useAppStore, useProject } from "../../state";
import { Button, EmptyState, Portal, Segmented, cx, useFocusTrap, useLayer, useScrollLock } from "../../ui";
import { useDesign } from "../store";
import { openOverlay } from "../uiStore";
import { FrameRender } from "./FrameRender";
import { compareShots, screensById } from "./status";

type Mode = "side" | "onion" | "diff";

export function CompareOverlay({ frameId, onClose }: { frameId: string; onClose: () => void }) {
  const frame = useDesign((s) => s.frames[frameId]);
  const slug = useDesign((s) => s.slug);
  const readOnly = useDesign((s) => s.readOnly);
  const screens = useAppStore((s) => (slug ? (s.boards[slug]?.screens ?? null) : null));
  const { data: project } = useProject(slug);
  const [mode, setMode] = useState<Mode>("side");
  const [pick, setPick] = useState(0);
  const [mix, setMix] = useState(50);
  const [view, setView] = useState({ w: window.innerWidth, h: window.innerHeight });
  const rootRef = useRef<HTMLDivElement>(null);
  useLayer(true, { modal: true, onEscape: onClose });
  useFocusTrap(rootRef, true);
  useScrollLock(true);
  useEffect(() => {
    const onResize = () => setView({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    if (!frame) onClose();
  }, [frame, onClose]);

  const screen = frame ? (screensById(screens)?.get(frame.screenId) ?? null) : null;
  const app = useMemo(() => (screen && project ? (project.apps.find((a) => a.id === screen.app) ?? null) : null), [screen, project]);
  const shots = useMemo(() => (frame ? compareShots(frame, screen, app) : []), [frame, screen, app]);
  if (!frame || !slug) return null;
  const sel = shots[Math.min(pick, shots.length - 1)] ?? null;

  const phone = view.w <= 760;
  const cols = mode === "side" ? 2 : 1;
  const gap = 32;
  const availW = view.w - (phone ? 24 : 96) - (cols - 1) * gap;
  const availH = view.h - 56 - (phone ? 96 : 88);
  const scale = Math.max(0.05, Math.min(1, availW / (cols * frame.width), availH / frame.height));
  const w = frame.width * scale;
  const shotH = sel ? (sel.shot.height / sel.shot.width) * w : 0;
  const url = sel ? scaledUrl(sel.shot, { width: w, pixelRatio: window.devicePixelRatio || 2 }) : null;

  return (
    <Portal>
      <div ref={rootRef} className="dz-play dz-cmp" role="dialog" aria-modal="true" aria-label={`Compare: ${frame.name}`} data-layer="">
        <header className="dz-play__bar">
          <div className="dz-play__left">
            <span className="dz-play__name">{frame.name}</span>
            {!phone && <span className="dz-play__count">{frame.screenId}</span>}
          </div>
          {sel && (
            <div className="dz-cmp__modes">
              <Segmented<Mode>
                label="Compare mode"
                size="sm"
                value={mode}
                onChange={setMode}
                items={[
                  { id: "side", label: phone ? "Side" : "Side by side" },
                  { id: "onion", label: phone ? "Onion" : "Onion skin" },
                  { id: "diff", label: "Difference" },
                ]}
              />
            </div>
          )}
          <div className="dz-play__right">
            <Button size="sm" variant="secondary" icon="x" onClick={onClose} data-autofocus>
              Close
            </Button>
          </div>
        </header>
        {!sel ? (
          <div className="dz-cmp__empty">
            <EmptyState
              icon="split-view"
              title="No screenshot of this screen yet"
              actions={
                <>
                  {!readOnly && frame.kind === "screen" && (
                    <Button variant="primary" icon="zap" onClick={() => openOverlay({ kind: "build", frameIds: [frame.id] })}>
                      Build this frame
                    </Button>
                  )}
                  <Button onClick={() => navigate(paths.board(slug))}>Open the board</Button>
                </>
              }
            >
              Compare shows the board's screen "{frame.screenId}" next to the design once a build or a capture takes it.
            </EmptyState>
          </div>
        ) : (
          <>
            <div className="dz-cmp__stage">
              {mode === "side" ? (
                <div className="dz-cmp__side" style={{ gap }}>
                  <figure className="dz-cmp__col">
                    <figcaption>Design</figcaption>
                    <div className="dz-cmp__pane" style={{ width: w, height: frame.height * scale }}>
                      <FrameRender frame={frame} scale={scale} />
                    </div>
                  </figure>
                  <figure className="dz-cmp__col">
                    <figcaption>{sel.label}</figcaption>
                    <div className="dz-cmp__pane" style={{ width: w, minHeight: frame.height * scale }}>
                      <img src={url!} alt={`${frame.screenId}: ${sel.label}`} width={w} height={shotH} draggable={false} />
                    </div>
                  </figure>
                </div>
              ) : (
                <div className="dz-cmp__stack" style={{ width: w, height: Math.max(frame.height * scale, shotH) }}>
                  <FrameRender frame={frame} scale={scale} className="dz-cmp__under" />
                  <img
                    className={cx("dz-cmp__over", mode === "diff" && "is-diff")}
                    src={url!}
                    alt={`${frame.screenId}: ${sel.label}`}
                    width={w}
                    height={shotH}
                    draggable={false}
                    style={{ opacity: mode === "onion" ? mix / 100 : 1 }}
                  />
                </div>
              )}
            </div>
            <footer className="dz-cmp__foot">
              {mode === "onion" && (
                <label className="dz-cmp__slider">
                  <span>Design</span>
                  <input type="range" min={0} max={100} value={mix} onChange={(e) => setMix(Number(e.target.value))} aria-label="Shot opacity" />
                  <span>Shot</span>
                </label>
              )}
              {mode === "diff" && <span className="dz-cmp__note">Black means the pixels match.</span>}
              {shots.length > 1 && (
                <Segmented<string> label="Shot" size="sm" value={String(Math.min(pick, shots.length - 1))} onChange={(v) => setPick(Number(v))} items={shots.map((s, i) => ({ id: String(i), label: s.label }))} />
              )}
            </footer>
          </>
        )}
      </div>
    </Portal>
  );
}
