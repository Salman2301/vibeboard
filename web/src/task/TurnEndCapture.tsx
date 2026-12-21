// What vibeboard's own capture is doing after the agent's turn ended with changes (task state "capturing"):
// the agent's thread is done, but the board keeps saying "Capturing" until every app's run has finished.
import type { Board, Task } from "../../../src/shared/types";
import { useRuns } from "../state";
import { RunStatusChip, plural } from "../ui";
import { appCount, runLine, turnEndRuns } from "./turnCapture";

export function TurnEndCapture({ task, slug, board }: { task: Task; slug: string; board: Board | null }) {
  const runs = useRuns(slug, { task: task.id });
  if (task.state !== "capturing") return null;
  const list = turnEndRuns(runs.data ?? []);
  const title = (app: string) => board?.sections.find((s) => s.app.id === app)?.app.title ?? app;
  return (
    <div className="turn-capture" role="status" aria-live="polite">
      <div className="turn-capture__title">The agent is done. vibeboard is capturing its changes{list.length ? ` on ${plural(appCount(list), "app")}` : ""}.</div>
      {list.length > 0 && (
        <ul className="turn-capture__runs">
          {list.map((r) => (
            <li key={r.id} className="turn-capture__run">
              <RunStatusChip status={r.status} />
              <span className="turn-capture__app">{title(r.app)}</span>
              <span className="turn-capture__line mono">{runLine(r)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
