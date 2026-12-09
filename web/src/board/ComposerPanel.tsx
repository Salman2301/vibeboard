// Comment mode in the side panel (desktop): the Comments tab turns into the composer. With a pin draft it is the whole
// composer (screen and device, target, text, tools, attachments, Send); before the first click it is the tool row and
// one line on what to do, above the comment list.
import { IconButton } from "../ui";
import { setMode, useBoardUi, type Draft } from "./boardStore";
import { Composer, ToolRow } from "./Composer";
import "./composer.css";

/** A pin draft: the composer fills the Comments tab. */
export function ComposerPanel({ draft }: { draft: Draft }) {
  return (
    <div className="side-panel side-panel--composer">
      <Composer draft={draft} />
    </div>
  );
}

/** Comment mode before a draft: pick a tool, then click or draw on a screen (or the empty board for a note). */
export function CommentModeBar() {
  const tool = useBoardUi((s) => s.tool);
  const hint =
    tool === "select"
      ? "Click an element on a screen to comment on it."
      : tool === "pin"
        ? "Click a screen to pin a comment there."
        : "Draw on a screen to comment on it, or on the empty board to mark it.";
  return (
    <div className="composer-panel">
      <div className="composer-panel__head">
        <span className="composer-panel__title">New comment</span>
        <IconButton icon="x" label="Leave comment mode (Esc)" size="sm" onClick={() => setMode("move")} />
      </div>
      <ToolRow />
      <p className="composer-panel__hint">{hint}</p>
    </div>
  );
}
