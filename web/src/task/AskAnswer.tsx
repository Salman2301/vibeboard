// A question's answer, in a popover above the bottom bar: the conversation streams in (compact, no composer), with
// Make this a change (relaunch the same text and context as a Change thread) and Open thread.
//   {answer && <AskAnswer taskId={answer.taskId} onClose={…} onMakeChange={…} onOpen={…} />}
import { useState } from "react";
import type { Id, Task } from "../../../src/shared/types";
import { useTask } from "../state";
import { Button, IconButton, SkeletonText } from "../ui";
import { Conversation } from "./Conversation";
import { StationLine } from "./Station";
import "./task.css";

export function AskAnswer({ taskId, onClose, onMakeChange, onOpen }: { taskId: Id; onClose: () => void; onMakeChange: (task: Task) => Promise<void>; onOpen: (task: Task) => void }) {
  const res = useTask(taskId);
  const task = res.data;
  const [busy, setBusy] = useState(false);
  return (
    <section className="ask-answer" role="dialog" aria-modal="false" aria-label={task ? `Answer to thread #${task.number}` : "Answer"}>
      <header className="ask-answer__head">
        <span className="ask-answer__title" title={task?.title}>
          {task ? (
            <>
              <span className="ask-answer__n">#{task.number}</span> {task.title}
            </>
          ) : (
            "Asking T3"
          )}
        </span>
        <IconButton icon="x" size="sm" label="Close the answer" onClick={onClose} />
      </header>
      {task && <StationLine task={task} compact className="ask-answer__station" />}
      <div className="ask-answer__body">{task ? <Conversation task={task} compact readOnly className="ask-answer__convo" /> : <SkeletonText lines={3} />}</div>
      {task && (
        <footer className="ask-answer__foot">
          <Button size="sm" variant="ghost" icon="arrow-right" onClick={() => onOpen(task)}>
            Open thread
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon="sparkle"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              await onMakeChange(task);
              setBusy(false);
            }}
          >
            Make this a change
          </Button>
        </footer>
      )}
    </section>
  );
}
