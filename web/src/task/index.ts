// Threads (DB and API name: task), shared by the board and the thread page.
//   <StationLine task={task} /> / <WorkingDot task={task} />      the thread's one live line and its dot
//   <ResultStrip task={task} slug={slug} onReview={…} />          before/after of the asked screen, Apply, Compare…
//   <ReviewOverlay project={slug} n={n} onClose={…} />            the tries over the whole canvas (?review=n)
//   <LiveOverlay task={task} … target={liveTarget(…)} />            the commented page served live from its checkout (?live=n)
//   <TaskReview task={task} slug={slug} />                         the thread page's body
//   <ThreadActions task={task} /> / <ThreadDetails task={task} />  Stop, Open in T3, ⋯ (model, access) / Details
//   <AskAnswer task={task} … />                                    a question's answer above the bottom bar
//   <ApplyButton … /> / <ApplyStatus … />                         one-tap Apply with its ▾ menu / how it goes, in place
//   <ApplyDialog … /> / <CompareDialog … />                        the dialogs on their own
export { TaskReview, ThreadHeader, TASK_KIND_META } from "./TaskReview";
export { Tries, tryShotsOf } from "./Tries";
export { ApplyDialog } from "./ApplyDialog";
export { ApplyButton, ApplyStatus } from "./ApplyButton";
export { CompareDialog, type CompareSide } from "./CompareDialog";
export { Conversation } from "./Conversation";
export { ThreadBlock, ThreadActions, ThreadDetails, TaskBanners, RUNTIME_MODES } from "./ThreadPanel";
export { RichText, plainText } from "./RichText";
export { StationLine, WorkingDot } from "./Station";
export { ReviewOverlay } from "./ReviewOverlay";
export { ResultStrip } from "./ResultStrip";
export { LiveOverlay, liveTarget, type LiveTarget } from "./LiveOverlay";
export { AskAnswer } from "./AskAnswer";
