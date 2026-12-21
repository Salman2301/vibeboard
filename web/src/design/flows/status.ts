// A frame's build status (docs/plans/design-canvas.md, "Frame status"): Draft, Designing (a design thread wrote it last
// and still works), Building (its last Build's thread runs), Needs you, Try ready, Failed, Built (the board has a shot
// of its screen id). Pure: computed from the frame, the project's threads and the board, so the label chip, the
// inspector card and Compare agree. Also the shot Compare puts next to the design, picked for the frame's device.
import { designDevice, type DesignFrame } from "../../../../src/shared/design";
import type { AppInfo, BoardScreen, Id, ShotRef, Task, TaskState } from "../../../../src/shared/types";
import type { Tone } from "../../ui";

export type FrameStatusKind = "draft" | "designing" | "building" | "waiting" | "needs" | "try" | "failed" | "built";

export interface FrameStatusInfo {
  kind: FrameStatusKind;
  /** The chip's words: "Building #12", "Try ready". */
  label: string;
  tone: Tone;
  /** The thread the status is about (the build, or the design thread); null for Draft and Built-without-thread. */
  task: Task | null;
  /** The board screen with the frame's screen id, when it has a shot. */
  screen: BoardScreen | null;
  /** In progress: the chip shows the live ring. */
  live: boolean;
}

/** Thread states where the agent (or vibeboard for it) is still at work. */
export const ACTIVE_STATES: readonly TaskState[] = ["sending", "preparing", "working", "capturing", "applying"];

const isActive = (t: Task): boolean => ACTIVE_STATES.includes(t.state);

/** The status of a frame. `tasks` by id; `screens` by screen id (the board's, null while it loads). */
export function frameStatusOf(frame: DesignFrame, tasks: Readonly<Record<Id, Task>>, screens: ReadonlyMap<string, BoardScreen> | null): FrameStatusInfo {
  const screen = screens?.get(frame.screenId) ?? null;
  const shot = screen && (screen.current || Object.values(screen.devices ?? {}).some((d) => d.current)) ? screen : null;
  const build = frame.build ? (tasks[frame.build.taskId] ?? null) : null;
  if (build) {
    const n = build.number;
    if (build.state === "waiting-t3") return { kind: "waiting", label: `Build #${n} waiting`, tone: "stale", task: build, screen: shot, live: false };
    if (isActive(build)) return { kind: "building", label: build.state === "capturing" ? `Capturing #${n}` : `Building #${n}`, tone: "agent", task: build, screen: shot, live: true };
    if (build.state === "needs-you") return { kind: "needs", label: `Needs you #${n}`, tone: "needs", task: build, screen: shot, live: false };
    if (build.state === "review") return { kind: "try", label: "Try ready", tone: "try", task: build, screen: shot, live: false };
    if (build.state === "failed") return { kind: "failed", label: "Build failed", tone: "error", task: build, screen: shot, live: false };
  }
  if (frame.updatedBy.kind === "agent" && frame.updatedBy.taskId) {
    const t = tasks[frame.updatedBy.taskId];
    if (t && t.kind === "design" && (isActive(t) || t.state === "waiting-t3" || t.state === "needs-you")) return { kind: "designing", label: "Designing", tone: "agent", task: t, screen: shot, live: isActive(t) };
  }
  if (shot) return { kind: "built", label: "Built", tone: "done", task: build, screen: shot, live: false };
  return { kind: "draft", label: "Draft", tone: "neutral", task: build, screen: null, live: false };
}

const screenMaps = new WeakMap<readonly BoardScreen[], Map<string, BoardScreen>>();

/** The board's screens by id (memoized per screens array). */
export function screensById(screens: readonly BoardScreen[] | null | undefined): Map<string, BoardScreen> | null {
  if (!screens) return null;
  let m = screenMaps.get(screens);
  if (!m) {
    m = new Map(screens.map((s) => [s.id, s]));
    screenMaps.set(screens, m);
  }
  return m;
}

export interface CompareShot {
  shot: ShotRef;
  /** "Current" or "Try 2 of #12". */
  label: string;
  /** The shot's width in CSS px (its capture viewport), for scaling it to the frame. */
  cssWidth: number;
}

/**
 * The shots Compare can put next to the frame, best first: the try of the frame's build when one waits for review,
 * then the screen's current shot on the device matching the frame (web: the preset's capture device; apps: the
 * primary). `app` is the screen's app (its devices name the primary).
 */
export function compareShots(frame: DesignFrame, screen: BoardScreen | null, app: AppInfo | null): CompareShot[] {
  if (!screen) return [];
  const out: CompareShot[] = [];
  const want = designDevice(frame.device)?.captureDevice ?? null;
  const primary = app?.devices?.[0] ?? (app?.platform === "web" ? "desktop" : null);
  const onPrimary = !want || want === primary;
  const dev = onPrimary ? null : (screen.devices?.[want] ?? null);
  const cands = onPrimary ? screen.candidates : (dev?.candidates ?? []);
  const cur = onPrimary ? screen.current : (dev?.current ?? null);
  const width = (s: ShotRef): number => s.capture?.viewport.w ?? (s.width > frame.width * 1.5 ? s.width / Math.max(1, Math.round(s.width / frame.width)) : s.width);
  const buildTry = frame.build ? cands.find((c) => c.taskId === frame.build!.taskId) : undefined;
  if (buildTry) out.push({ shot: buildTry, label: `Try ${buildTry.iteration} of #${buildTry.taskNumber}`, cssWidth: width(buildTry) });
  if (cur) out.push({ shot: cur, label: cur.version ? `Current · v${cur.version}` : "Current", cssWidth: width(cur) });
  // No shot on the matching device: fall back to the primary's, so Compare still shows something.
  if (!out.length && !onPrimary && screen.current) out.push({ shot: screen.current, label: "Current (other device)", cssWidth: width(screen.current) });
  return out;
}
