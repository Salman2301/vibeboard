// A frame's build status on the canvas (docs/plans/design-canvas.md, "Frame status"): the chip in each frame label
// (Designing, Building #n, Needs you, Try ready, Built, Build failed; nothing for a draft, to keep the canvas calm),
// and FrameStatusCard, the fuller version with the thread's live line and its next step (Review, Compare, Open
// thread) for a panel. A click on the chip does the obvious next thing: Try ready opens the review on the board,
// Built opens Compare, a running or failed build opens its thread.
import type { DesignFrame } from "../../../../src/shared/design";
import { navigate, paths } from "../../router";
import { useAppStore, useBoard, useTasks } from "../../state";
import { StationLine } from "../../task";
import { Badge, Button, cx, type IconName } from "../../ui";
import { useDesign } from "../store";
import { openOverlay } from "../uiStore";
import { frameStatusOf, screensById, type FrameStatusInfo } from "./status";
import "./flows.css";

/** The status of a frame, live (threads and board from the app store). */
export function useFrameStatus(frame: DesignFrame): FrameStatusInfo {
  const slug = useDesign((s) => s.slug);
  const tasks = useAppStore((s) => s.tasks);
  const screens = useAppStore((s) => (slug ? (s.boards[slug]?.screens ?? null) : null));
  return frameStatusOf(frame, tasks, screensById(screens));
}

/** Loads what the statuses read (the project's threads and its board). Mounted once by the page. */
export function useStatusData(slug: string | null): void {
  useTasks(slug);
  useBoard(slug);
}

/** The next step a status offers: label and what it does. */
function nextStep(slug: string, frame: DesignFrame, st: FrameStatusInfo): { label: string; run: () => void } | null {
  const t = st.task;
  switch (st.kind) {
    case "try":
      return t ? { label: "Review", run: () => navigate(paths.board(slug, { review: t.number })) } : null;
    case "built":
      return { label: "Compare", run: () => openOverlay({ kind: "compare", frameId: frame.id }) };
    case "draft":
      return null;
    default:
      return t ? { label: "Open thread", run: () => navigate(paths.task(slug, t.number)) } : null;
  }
}

const TITLES: Record<FrameStatusInfo["kind"], string> = {
  draft: "Not built yet",
  designing: "The AI designer is working on this frame",
  building: "A build thread is implementing this frame",
  waiting: "The build waits for T3 to connect",
  needs: "The build thread waits for your answer",
  try: "The build captured this screen: review the try",
  failed: "The build thread failed",
  built: "The board has this screen: compare it with the design",
};

const ICONS: Record<FrameStatusInfo["kind"], IconName> = {
  draft: "pen",
  designing: "sparkle",
  building: "zap",
  waiting: "clock",
  needs: "bell",
  try: "sparkle",
  failed: "error",
  built: "check",
};

export function FrameStatus({ frame }: { frame: DesignFrame }) {
  const slug = useDesign((s) => s.slug);
  const st = useFrameStatus(frame);
  if (st.kind === "draft" || !slug) return null;
  const step = nextStep(slug, frame, st);
  const chip = (
    <Badge tone={st.tone} live={st.live} icon={st.live ? undefined : ICONS[st.kind]} className="dz-status__chip">
      {st.label}
    </Badge>
  );
  if (!step) return chip;
  return (
    <button type="button" className="dz-status" data-dz-ui="" title={`${TITLES[st.kind]}. ${step.label}.`} onClick={step.run}>
      {chip}
    </button>
  );
}

/** The status with the thread's live line and the next step, for a panel (the inspector's frame section). */
export function FrameStatusCard({ frame, className }: { frame: DesignFrame; className?: string }) {
  const slug = useDesign((s) => s.slug);
  const st = useFrameStatus(frame);
  if (!slug) return null;
  const step = nextStep(slug, frame, st);
  return (
    <div className={cx("dz-status-card", className)}>
      <div className="dz-status-card__row">
        <Badge tone={st.tone} live={st.live}>
          {st.label}
        </Badge>
        {step && (
          <Button size="sm" variant="ghost" className="dz-status-card__step" onClick={step.run}>
            {step.label}
          </Button>
        )}
      </div>
      <p className="dz-status-card__text">
        {st.task && (st.kind === "building" || st.kind === "designing") ? <StationLine task={st.task} compact /> : TITLES[st.kind]}
      </p>
      {st.kind === "built" && st.task === null && frame.build && <p className="dz-status-card__text">Built by thread #{frame.build.taskNumber}.</p>}
    </div>
  );
}
