// The thread's one live line and its working dot:
//   <StationLine task={task} />            "Queued #2 for a web table", "Setting up web-1 · installing deps", "Working · 2m"
//   <StationLine task={task} compact />    the same, no action button (rows, popovers)
//   <WorkingDot task={task} />             a pulsing dot while the thread does something
import { useEffect, useState } from "react";
import type { Task } from "../../../src/shared/types";
import { api } from "../api";
import { action, slugOf, useViewer } from "../state";
import { Button, cx } from "../ui";
import { BUSY_PHASES, isBusy, stationLine, stationOf } from "./stationText";
import "./task.css";

/** Date.now(), ticking every second while `on`. */
function useTick(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

export function StationLine({ task, compact, className }: { task: Task; compact?: boolean; className?: string }) {
  const viewer = useViewer();
  const st = stationOf(task);
  const busy = !!st && BUSY_PHASES.includes(st.phase);
  const now = useTick(busy && st?.since != null);
  const [starting, setStarting] = useState(false);
  // Guests see the state chip only.
  if (!st || viewer?.role !== "owner") return null;
  const line = stationLine(st, now);
  if (!line) return null;
  const slug = slugOf(task.projectId);
  return (
    <span className={cx("station", `station--${st.phase}`, compact && "station--compact", className)} role="status" title={line}>
      <span className="station__text">{line}</span>
      {!compact && st.action === "start-local-env" && slug && (
        <Button
          size="sm"
          variant="ghost"
          icon="play"
          loading={starting}
          className="station__action"
          onClick={async (e) => {
            e.stopPropagation();
            setStarting(true);
            await action(() => api.localEnvAction(slug, "up"), { success: "Starting the local stack" });
            setStarting(false);
          }}
        >
          Start
        </Button>
      )}
    </span>
  );
}

export function WorkingDot({ task, className }: { task: Task; className?: string }) {
  if (!isBusy(task)) return null;
  return <span className={cx("working-dot", className)} role="img" aria-label="Working" />;
}
