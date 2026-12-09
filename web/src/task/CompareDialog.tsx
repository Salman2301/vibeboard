// Full compare of two shots: side by side, swipe, onion skin, pixel diff (api.compare).
import { useEffect, useState } from "react";
import type { Annotation } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { Annotations } from "../board/Pins";
import { Badge, Dialog, ErrorState, Segmented, Skeleton, cx, useIsPhone } from "../ui";

export interface CompareSide {
  id: string | null;
  url: string;
  width: number;
  height: number;
  label: string;
  tone?: "try" | "neutral" | "done";
  /** The comment's marks on this shot (the commented before): its drawings and its pin, in % of the shot. */
  marks?: { annotations: Annotation[]; pin: { x: number; y: number; n: number } | null } | null;
}

/** A side's marks over its image (the parent is position: relative and has the image's aspect ratio). */
export function ShotMarks({ side }: { side: CompareSide | null }) {
  if (!side?.marks) return null;
  const m = side.marks;
  return (
    <>
      <Annotations items={m.annotations} w={side.width} h={side.height} className="shot-marks__ink" />
      {m.pin && (
        <span className="shot-marks__pin" style={{ left: `${m.pin.x}%`, top: `${m.pin.y}%` }} aria-label={`Comment #${m.pin.n}`}>
          {m.pin.n}
        </span>
      )}
    </>
  );
}

type Mode = "side" | "swipe" | "onion" | "diff";

export function CompareDialog({ open, onClose, project, title, a, b }: { open: boolean; onClose: () => void; project: string; title: string; a: CompareSide | null; b: CompareSide | null }) {
  const phone = useIsPhone();
  const [mode, setMode] = useState<Mode>("side");
  const [pos, setPos] = useState(50);
  const [diff, setDiff] = useState<{ status: "idle" | "loading" | "ready" | "error"; url?: string; percent?: number; error?: string }>({ status: "idle" });
  const canDiff = !!(a?.id && b?.id);

  const [retry, setRetry] = useState(0);
  const aId = a?.id ?? null;
  const bId = b?.id ?? null;
  useEffect(() => {
    if (open) setPos(50);
  }, [open, aId, bId]);

  useEffect(() => {
    if (!open || !aId || !bId) return;
    let live = true;
    setDiff({ status: "loading" });
    api
      .compare(project, aId, bId)
      .then((r) => live && setDiff({ status: "ready", url: r.url, percent: r.percent }))
      .catch((err) => live && setDiff({ status: "error", error: errorMessage(err) }));
    return () => {
      live = false;
    };
  }, [open, project, aId, bId, retry]);

  if (!a || !b) return null;
  const wide = b.width > b.height;
  const frameStyle = { aspectRatio: `${b.width} / ${b.height}` };

  return (
    <Dialog open={open} onClose={onClose} title={title} size="xl" className="cmp-dialog" icon="split-view">
      <div className="cmpd">
        <div className="cmpd__bar">
          <Segmented<Mode>
            label="Compare mode"
            size="sm"
            value={mode}
            onChange={setMode}
            items={[
              { id: "side", label: phone ? "Side" : "Side by side", icon: "split-view" },
              { id: "swipe", label: "Swipe", icon: "chevrons-up-down" },
              { id: "onion", label: "Onion", icon: "layers" },
              { id: "diff", label: "Diff", icon: "diff", disabled: !canDiff, title: canDiff ? undefined : "Needs two captured shots" },
            ]}
          />
          <span className="cmpd__legend">
            <Badge tone={a.tone ?? "neutral"}>A · {a.label}</Badge>
            <Badge tone={b.tone ?? "try"}>B · {b.label}</Badge>
            {diff.status === "ready" && (
              <Badge tone={diff.percent ? "unexpected" : "done"} className="badge--mono">
                {diff.percent?.toFixed(1)}% changed
              </Badge>
            )}
          </span>
        </div>

        <div className={cx("cmpd__stage", wide && "is-wide")}>
          {mode === "side" && (
            <div className="cmpd__side">
              {[a, b].map((s, i) => (
                <figure key={i} className="cmpd__fig">
                  <figcaption className="cmpd__cap">{i === 0 ? "A" : "B"} · {s.label}</figcaption>
                  <div className="cmpd__frame" style={{ aspectRatio: `${s.width} / ${s.height}` }}>
                    <img src={s.url} alt={`${s.label}`} />
                    <ShotMarks side={s} />
                  </div>
                </figure>
              ))}
            </div>
          )}

          {mode === "swipe" && (
            <div className="cmpd__single">
              <div className="cmpd__frame cmpd__frame--stack" style={frameStyle}>
                <img src={a.url} alt={`A · ${a.label}`} />
                <img src={b.url} alt={`B · ${b.label}`} className="cmpd__over" style={{ clipPath: `inset(0 0 0 ${pos}%)` }} />
                <span className="cmpd__handle" style={{ left: `${pos}%` }} aria-hidden="true" />
                <span className="cmpd__tag cmpd__tag--a">A</span>
                <span className="cmpd__tag cmpd__tag--b">B</span>
              </div>
              <label className="cmpd__slider">
                <span className="sr-only">Swipe position</span>
                <input type="range" min={0} max={100} value={pos} onChange={(e) => setPos(Number(e.target.value))} aria-valuetext={`${pos}% A, ${100 - pos}% B`} />
              </label>
            </div>
          )}

          {mode === "onion" && (
            <div className="cmpd__single">
              <div className="cmpd__frame cmpd__frame--stack" style={frameStyle}>
                <img src={a.url} alt={`A · ${a.label}`} />
                <img src={b.url} alt={`B · ${b.label}`} className="cmpd__over" style={{ opacity: pos / 100 }} />
              </div>
              <label className="cmpd__slider">
                <span className="cmpd__slider-label">A</span>
                <input type="range" min={0} max={100} value={pos} onChange={(e) => setPos(Number(e.target.value))} aria-label="Opacity of B" aria-valuetext={`B at ${pos}%`} />
                <span className="cmpd__slider-label">B</span>
              </label>
            </div>
          )}

          {mode === "diff" && (
            <div className="cmpd__single">
              {diff.status === "error" ? (
                <ErrorState title="Couldn't compute the diff" error={diff.error} onRetry={() => setRetry((n) => n + 1)} />
              ) : diff.status !== "ready" ? (
                <div className="cmpd__frame" style={frameStyle}>
                  <Skeleton width="100%" height="100%" radius={0} />
                </div>
              ) : (
                <div className="cmpd__frame" style={frameStyle}>
                  <img src={diff.url} alt={`Pixel diff, ${diff.percent}% changed`} />
                </div>
              )}
              <p className="cmpd__note">Changed pixels are highlighted on a dimmed copy of A.</p>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
