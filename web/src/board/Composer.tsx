// The comment composer. Top to bottom: the screen and device, the target (element breadcrumbs), the text with
// @-mentions, the tool row (select, pin, marks, ink, stroke, undo), attachments (paste / drop / pick), and the Send
// split button. On desktop it sits in the side panel's Comments tab (ComposerPanel); it floats only for sticky notes,
// and phones get it in a sheet. With T3 connected a pin is sent to T3 by default (Mod+Enter); Shift+Mod+Enter saves it
// as a comment only.
import { useRef, useState, type DragEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Attachment, BoardScreen, Comment, Shot } from "../../../src/shared/types";
import { api } from "../api";
import { setQuery } from "../router";
import { action, createCommentOptimistic, useComments, useT3 } from "../state";
import { Callout, Icon, IconButton, Kbd, Popover, Spinner, Tooltip, cx, isMac, toast, useIsPhone } from "../ui";
import { ToolGlyph } from "./Annotate";
import { COMMENT_INKS, INK_HEX, type CommentTool } from "./annotations";
import { cancelDraft, clearDraft, patchDraft, setInk, setMode, setRepin, setStroke, setTool, useBoardUi, type Draft, type StrokeSize } from "./boardStore";
import { useBoardCtx } from "./context";
import { screenOn } from "./devices";
import { variantLabel } from "./variants";
import { ElementCrumbs } from "./ElementCrumbs";
import { MentionInput } from "./MentionInput";
import { liveTaskForPin } from "./model";
import { SendOptions, SendSplitButton, toTarget, type SendChoice } from "./SendTarget";
import "./elements.css";
import "./composer.css";

const TOOLS: { id: CommentTool; label: string }[] = [
  { id: "select", label: "Select an element" },
  { id: "pin", label: "Pin a spot" },
  { id: "box", label: "Box (shift: square)" },
  { id: "ellipse", label: "Ellipse (shift: circle)" },
  { id: "arrow", label: "Arrow (shift: 45°)" },
  { id: "line", label: "Line (shift: 45°)" },
  { id: "pen", label: "Pen" },
];
const STROKES: { id: StrokeSize; label: string; px: number }[] = [
  { id: 1, label: "Thin", px: 2 },
  { id: 2, label: "Medium", px: 4 },
  { id: 3, label: "Thick", px: 7 },
];

/** The shot a pin draft is on (a card's current one, or the before of a work page). */
export function draftShot(screen: BoardScreen | null | undefined, draft: Pick<Draft, "shotId" | "device">): Shot | null {
  if (!screen) return null;
  const on = screenOn(screen, draft.device);
  const shots = [on?.current, screen.current, screen.before].filter((s): s is Shot => !!s);
  return shots.find((s) => s.id === draft.shotId) ?? on?.current ?? null;
}

/** Drop the draft and put the side panel back the way it was when the draft started (Esc, Cancel). */
export function dropDraft(): void {
  const back = cancelDraft();
  if (back) setQuery({ panel: back.panel, comment: back.comment, task: back.task });
}

/**
 * The tool row: Select element · Pin · Box · Ellipse · Arrow · Line · Pen, the ink colours, three stroke sizes and Undo.
 * `mapless`: the draft's shot has no element map (not a web capture), so Select is off.
 */
export function ToolRow({ mapless = false, undo }: { mapless?: boolean; undo?: (() => void) | null }) {
  const tool = useBoardUi((s) => s.tool);
  const ink = useBoardUi((s) => s.ink);
  const stroke = useBoardUi((s) => s.stroke);
  return (
    <div className="tool-row" role="toolbar" aria-label="Comment tools">
      {TOOLS.map((t) => {
        const off = t.id === "select" && mapless;
        const label = off ? "Select an element: web captures only" : t.label;
        return (
          <Tooltip key={t.id} label={label}>
            <button type="button" className={cx("board-draw-bar__tool", tool === t.id && !off && "is-on")} aria-label={label} aria-pressed={tool === t.id && !off} disabled={off} onClick={() => setTool(t.id)}>
              <ToolGlyph tool={t.id} />
            </button>
          </Tooltip>
        );
      })}
      <span className="board-draw-bar__sep" aria-hidden="true" />
      {/* Ink and stroke share one small popover, so the row stays one line at the panel's 300px minimum. */}
      <Popover
        placement="bottom-start"
        title="Ink and stroke"
        trigger={(p) => (
          <Tooltip label="Ink and stroke">
            <button {...p} type="button" className="board-draw-bar__tool tool-row__ink" aria-label="Ink and stroke">
              <span className="tool-row__ink-dot" style={{ background: ink, height: STROKES.find((s) => s.id === stroke)?.px ?? 3 }} />
            </button>
          </Tooltip>
        )}
      >
        <div className="tool-row__pop">
          <div className="tool-row__pop-line">
            {COMMENT_INKS.map((c) => (
              <button key={c} type="button" className={cx("board-draw-bar__swatch", `ink--${c}`, ink === INK_HEX[c] && "is-on")} title={c} aria-label={`Colour: ${c}`} aria-pressed={ink === INK_HEX[c]} onClick={() => setInk(INK_HEX[c])} />
            ))}
          </div>
          <div className="tool-row__pop-line">
            {STROKES.map((s) => (
              <button key={s.id} type="button" className={cx("board-draw-bar__size", stroke === s.id && "is-on")} title={`${s.label} stroke`} aria-label={`${s.label} stroke`} aria-pressed={stroke === s.id} onClick={() => setStroke(s.id)}>
                <span style={{ height: s.px }} />
              </button>
            ))}
          </div>
        </div>
      </Popover>
      {undo !== undefined && <IconButton icon="undo" label="Undo the last mark" size="sm" disabled={!undo} onClick={() => undo?.()} />}
    </div>
  );
}

export function Composer({ draft, onDone }: { draft: Draft; onDone?: (c: Comment | null) => void }) {
  const ctx = useBoardCtx();
  const phone = useIsPhone();
  const repin = useBoardUi((s) => s.repin);
  const comments = useComments(ctx.slug).data ?? [];
  const t3 = useT3();
  const screen = draft.screenId ? ctx.screens.get(draft.screenId) : null;
  const shot = draftShot(screen, draft);
  const liveTask = ctx.owner && screen ? liveTaskForPin(screen.id, shot, comments, ctx.tasks) : null;
  // With T3 connected a pin goes to T3 (the live task whose try it is on, or the screen's live thread); else it is
  // saved as a comment.
  const t3Default = ctx.owner && draft.kind === "pin" && !!t3.data?.connected;
  const [picked, setChoice] = useState<SendChoice | null>(null);
  const choice: SendChoice = picked ?? (t3Default ? (liveTask ? { kind: "task", task: liveTask } : { kind: "new", model: null, runtimeMode: null }) : { kind: "comment" });
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const dirty = !!screen?.current?.git.dirty;
  const toT3 = choice.kind !== "comment";

  const upload = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/") || f.size < 10 * 1024 * 1024);
    if (!images.length) return;
    patchDraft((d) => ({ uploading: d.uploading + images.length }));
    for (const f of images) {
      try {
        const a: Attachment = await api.uploadAttachment(ctx.slug, f);
        patchDraft((d) => ({ attachments: [...d.attachments, a], uploading: Math.max(0, d.uploading - 1) }));
      } catch (err) {
        patchDraft((d) => ({ uploading: Math.max(0, d.uploading - 1) }));
        toast.error(`Couldn't attach ${f.name}`, err);
      }
    }
  };

  const cancel = () => {
    dropDraft();
    if (repin) setRepin(null);
    onDone?.(null);
  };

  /** Send with the chosen target, or save it as a comment only (`commentOnly`: Shift+Mod+Enter). */
  const submit = async (commentOnly = false) => {
    if (busy) return;
    const text = draft.text.trim();
    if (!text && !draft.annotations.length && !draft.attachments.length) {
      toast.warning("Write something, or draw on the screenshot, first");
      return;
    }
    const send: SendChoice = commentOnly ? { kind: "comment" } : choice;
    if (send.kind === "thread" && !send.threadId) {
      toast.warning("Pick a T3 thread first");
      return;
    }
    setBusy(true);
    try {
      const fallback = repin ? `(Re-pinned from #${repin.number}) ${repin.text}` : "";
      const c = await createCommentOptimistic(ctx.slug, {
        screenId: draft.screenId,
        shotId: draft.shotId,
        x: draft.x,
        y: draft.y,
        text: text || fallback || "(see the marks on the screenshot)",
        annotations: draft.annotations.length ? draft.annotations : repin?.annotations,
        attachmentIds: draft.attachments.map((a) => a.id),
        target: draft.kind === "pin" ? draft.target : null,
      }, draft.kind === "pin" ? draft.device : null);
      if (repin) {
        await action(() => api.resolveComment(ctx.slug, repin.id, true, `Re-pinned as #${c.number}`));
        setRepin(null);
      }
      const target = toTarget(send);
      clearDraft();
      setMode("move");
      if (target && ctx.owner) {
        const task = await action(() => api.sendComment(ctx.slug, c.id, target));
        // The thread opens in the side panel, on this board.
        if (task && !phone) setQuery({ panel: "tasks", task: task.number, comment: null }, { replace: false });
        else if (task) toast.success(target.kind === "task" ? `Added to thread #${task.number}` : `Sent to T3 as thread #${task.number}`);
      } else if (!ctx.owner) {
        toast.success("Sent. It shows once the owner approves it.");
      } else {
        toast.success(draft.kind === "note" ? "Note added" : `Comment #${c.number} added`);
      }
      onDone?.(c);
    } catch {
      /* createCommentOptimistic toasted */
    } finally {
      setBusy(false);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const files = [...e.dataTransfer.files];
    if (files.length) void upload(files);
  };
  // Shift+Mod+Enter: a comment only (caught before the text field's own Mod+Enter).
  const onKeyDownCapture = (e: ReactKeyboardEvent) => {
    if (e.key !== "Enter" || !e.shiftKey || !(isMac ? e.metaKey : e.ctrlKey)) return;
    e.preventDefault();
    e.stopPropagation();
    void submit(true);
  };

  const title = repin ? `Re-pin #${repin.number}` : draft.kind === "pin" ? "New comment" : "Sticky note";
  const app = screen ? ctx.apps.get(screen.app) : null;
  const device = draft.kind === "pin" && app ? variantLabel(draft.device, app, screen?.variants, ctx.board.roles) : "";
  return (
    <div
      className={cx("composer", dragOver && "is-drag-over")}
      onKeyDownCapture={onKeyDownCapture}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={onDrop}
    >
      <div className="composer__body">
        <div className="composer__head">
          <span className="composer__title" title={screen ? `${title} · ${screen.title}${device ? ` · ${device}` : ""}` : title}>
            {title}
            {screen && <span className="composer__where"> · {screen.title}</span>}
            {device && <span className="composer__where"> · {device}</span>}
            {draft.kind === "note" && <span className="composer__where"> on the board</span>}
          </span>
          <IconButton icon="x" label="Cancel (Esc)" size="sm" onClick={cancel} />
        </div>
        {draft.kind === "pin" &&
          (draft.target ? (
            <ElementCrumbs slug={ctx.slug} target={draft.target} owner={ctx.owner} />
          ) : (
            <p className="composer__target">{shot?.mapHash ? "A spot on the screen. Click an element to comment on it." : "A spot on the screen."}</p>
          ))}
        <MentionInput
          value={draft.text}
          onChange={(text) => patchDraft({ text })}
          label="Comment"
          placeholder={draft.kind === "pin" ? "What should change here? @ to mention a screen or a thread" : "A note for the board. @ to mention a screen"}
          onSubmit={() => void submit()}
          onPasteFiles={(f) => void upload(f)}
          autoFocus
        />
        {draft.kind === "pin" && <ToolRow mapless={!shot?.mapHash} undo={draft.annotations.length ? () => patchDraft((d) => ({ annotations: d.annotations.slice(0, -1) })) : null} />}
        {(draft.attachments.length > 0 || draft.uploading > 0) && (
          <div className="attach-row">
            {draft.attachments.map((a) => (
              <div key={a.id} className="attach-row__item">
                {a.mime.startsWith("image/") ? <img src={a.url} alt={a.name} /> : <Icon name="file" size={18} />}
                <button type="button" className="attach-row__remove" aria-label={`Remove ${a.name}`} onClick={() => patchDraft((d) => ({ attachments: d.attachments.filter((x) => x.id !== a.id) }))}>
                  <Icon name="x" size={11} stroke={2.4} />
                </button>
              </div>
            ))}
            {Array.from({ length: draft.uploading }, (_, i) => (
              <div key={`u${i}`} className="attach-row__item attach-row__item--loading">
                <Spinner size={14} label="Uploading" />
              </div>
            ))}
          </div>
        )}
        {toT3 && ctx.owner && <SendOptions slug={ctx.slug} choice={choice} onChoice={setChoice} />}
        {toT3 && dirty && (
          <Callout tone="warning" icon="git-branch" className="composer__note">
            The agent will start from your uncommitted state.
          </Callout>
        )}
        {!ctx.owner && <p className="composer__guest">The owner approves guest comments before anyone acts on them.</p>}
      </div>
      <div className="composer__footer">
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            void upload(files);
          }}
        />
        <Tooltip label="Attach images (or paste or drop them)">
          <button type="button" className="composer__attach" onClick={() => fileRef.current?.click()} aria-label="Attach images">
            <Icon name="paperclip" size={16} />
          </button>
        </Tooltip>
        <Tooltip label={toT3 ? "Shift+Mod+Enter saves it as a comment only" : "Send"}>
          <span className="composer__keys">
            <Kbd keys="mod+enter" tone="subtle" />
          </span>
        </Tooltip>
        {ctx.owner ? (
          <SendSplitButton choice={choice} onChoice={setChoice} liveTask={liveTask} busy={busy || draft.uploading > 0} onSend={() => void submit()} commentHint="Shift+Mod+Enter" />
        ) : (
          <button type="button" className="split-button__solo" onClick={() => void submit()} disabled={busy}>
            {busy ? <Spinner size={14} /> : <Icon name="comment" size={14} />}
            Comment
          </button>
        )}
      </div>
    </div>
  );
}
