// A comment (the "Comment #n" sheet and panel): text, the element it is pinned to, marks, attachments, replies, its thread(s) and the
// owner's actions.
// Rendered in the popover next to the pin, in phone sheets and in the sidebar.
import { useEffect, useState } from "react";
import type { Annotation, Attachment, Comment, ComponentTarget, ElementTarget, Reply, Task } from "../../../src/shared/types";
import { api } from "../api";
import { toQueryString } from "../router";
import { action, replyOptimistic, useCatalog, useComments, useScreen, useShare } from "../state";
import { Avatar, Badge, Button, Callout, ConfirmDialog, CopyButton, Dialog, Icon, IconButton, ModelBadge, RelativeTime, TaskStateChip, THREAD_STATE, cx, isMac, plural, toast } from "../ui";
import { setRepin } from "./boardStore";
import { useBoardCtx } from "./context";
import { formatDevices, screenOn, withDevice } from "./devices";
import { hasRoleSwitch, variantLabel } from "./variants";
import { elementLabel } from "./elementPick";
import { parseSource } from "../code/source";
import { openCode } from "../code/store";
import { MentionInput } from "./MentionInput";
import { BUSY_TASK_STATES, PIN_STATE_LABEL, isOrphan, latestTask, liveTaskForPin, markSeen, pinState, truncate } from "./model";
import { Annotations } from "./Pins";
import { RichText } from "./RichText";
import { SendOptions, SendSplitButton, toTarget, type SendChoice } from "./SendTarget";
import "./elements.css";

function ReplyItem({ r, comment }: { r: Reply; comment: Comment }) {
  const ctx = useBoardCtx();
  const pending = r.approval === "pending";
  return (
    <li className={cx("reply", `reply--${r.author.kind}`, pending && "reply--pending", r.approval === "rejected" && "reply--rejected")}>
      <Avatar author={r.author} size={22} />
      <div className="reply__body">
        <div className="reply__meta">
          <span className="reply__author">{r.author.kind === "agent" ? `${r.author.name} (agent)` : r.author.name}</span>
          <RelativeTime date={r.createdAt} className="reply__time" />
          {r.forwardedAt && ctx.owner && (
            <span className="reply__fwd" title="Sent on to its T3 thread">
              <Icon name="send" size={10} /> sent to T3
            </span>
          )}
        </div>
        <div className="reply__text">
          <RichText text={r.text} />
        </div>
        {pending && !ctx.owner && <div className="reply__note">Waiting for the owner's approval</div>}
        {pending && ctx.owner && (
          <div className="reply__approve">
            <span>Guest reply waiting for approval</span>
            <Button size="sm" variant="secondary" icon="check" onClick={() => void action(() => api.approveReply(ctx.slug, comment.id, r.id, "approved"), { success: "Reply approved" })}>
              Approve
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void action(() => api.approveReply(ctx.slug, comment.id, r.id, "rejected"))}>
              Reject
            </Button>
          </div>
        )}
      </div>
    </li>
  );
}

function TaskBlock({ task }: { task: Task }) {
  const ctx = useBoardCtx();
  const catalog = useCatalog();
  const th = task.thread;
  const tryN = task.iterations.length ? task.iterations[task.iterations.length - 1].n : null;
  return (
    <div className={cx("task-block", BUSY_TASK_STATES.includes(task.state) && "task-block--live")}>
      <div className="task-block__head">
        <span className="task-block__n">Thread #{task.number}</span>
        <TaskStateChip state={task.state} tryNumber={tryN} kind={task.kind} />
        {ctx.owner && th && th.state !== "idle" && (
          <Badge tone={THREAD_STATE[th.state].tone} icon={THREAD_STATE[th.state].icon} live={THREAD_STATE[th.state].live} title={`T3 thread: ${THREAD_STATE[th.state].description}`}>
            T3 · {THREAD_STATE[th.state].label.toLowerCase()}
          </Badge>
        )}
      </div>
      {ctx.owner && th?.title && (
        <div className="task-block__title" title="The T3 thread title">
          <span className="board-keytag">T3</span>
          {th.title}
        </div>
      )}
      {ctx.owner && (task.model || th?.modelLabel) && <ModelBadge selection={task.model} label={task.model ? undefined : th?.modelLabel} catalog={catalog} />}
      {task.state === "waiting-t3" && (
        <Callout tone="warning" icon="plug">
          Not sent yet: T3 is offline. It goes out as soon as T3 is back.
        </Callout>
      )}
      {task.state === "needs-you" && th?.pendingRequest && ctx.owner && (
        <Callout tone="warning" icon="bell">
          {th.pendingRequest.summary ?? "The agent is waiting on you."}
        </Callout>
      )}
      {task.error && ctx.owner && (
        <Callout tone="error" icon="error">
          {task.error}
        </Callout>
      )}
      {ctx.owner && th?.latestMessage && (
        <p className="task-block__msg">
          <Icon name="sparkle" size={12} />
          {truncate(th.latestMessage.text, 180)}
        </p>
      )}
      <div className="task-block__actions">
        <Button size="sm" variant={task.state === "review" ? "primary" : "secondary"} icon={task.state === "review" ? "sparkle" : "arrow-right"} onClick={() => ctx.openTask(task.number)}>
          {task.state === "review" && tryN ? `Review try ${tryN}` : "Open thread"}
        </Button>
        {ctx.owner && th?.link && (
          <a className="btn btn--ghost btn--sm" href={isMac ? th.link : th.link.replace(/^t3code:\/\/threads\//, "https://app.t3.codes/")} target={isMac ? undefined : "_blank"} rel="noreferrer">
            <Icon name="external" size={13} />
            Open in T3
          </a>
        )}
      </div>
    </div>
  );
}

/** The element the pin is on, as the capture recorded it (guests get no component or source). */
function TargetBlock({ target }: { target: ElementTarget }) {
  return (
    <div className="el-target" aria-label="Pinned to an element">
      <div className="el-target__head">
        <Icon name="code" size={13} />
        <span>Pinned to</span>
        <b>{elementLabel(target)}</b>
      </div>
      <div className="el-target__row">
        <span className="el-target__key">Selector</span>
        <code>{target.selector}</code>
        <CopyButton text={target.selector} label="Copy selector" />
      </div>
      {target.component.length > 0 && (
        <div className="el-target__row">
          <span className="el-target__key">Component</span>
          <code className="el-target__chain" title="Innermost first">
            {target.component.slice(0, 4).join(" ‹ ")}
          </code>
        </div>
      )}
      {target.source && (
        <div className="el-target__row">
          <span className="el-target__key">Source</span>
          <code title="Approximate">{target.source}</code>
          <CopyButton text={target.source} label="Copy source path" />
        </div>
      )}
      {target.about && <ComponentRows about={target.about} />}
    </div>
  );
}

/** The React component the comment is about (owner only: the daemon never sends it to guests). */
function ComponentRows({ about }: { about: ComponentTarget }) {
  const site = parseSource(about.source);
  return (
    <>
      <div className="el-target__row">
        <span className="el-target__key">About</span>
        <b>{about.scope === "type" ? `every ${about.name}` : about.name}</b>
        <span className="el-target__note">
          {about.instanceCount} element{about.instanceCount === 1 ? "" : "s"} here
        </span>
      </div>
      {about.chain.length > 1 && (
        <div className="el-target__row">
          <span className="el-target__key">Inside</span>
          <code className="el-target__chain" title="Outermost first">
            {about.chain
              .slice(0, 5)
              .map((c) => c.name)
              .reverse()
              .join(" › ")}
          </code>
        </div>
      )}
      {about.source && (
        <div className="el-target__row">
          <span className="el-target__key">Written in</span>
          {site ? (
            <button type="button" className="el-target__link" onClick={() => openCode({ path: site.path, line: site.line, name: about.name, approx: true, locate: true })} title="Open in the code viewer">
              <code>{about.source}</code>
            </button>
          ) : (
            <code>{about.source}</code>
          )}
          <CopyButton text={about.source} label="Copy source path" />
        </div>
      )}
    </>
  );
}

export function Lightbox({ src, alt, onClose, annotations, w, h }: { src: string | null; alt: string; onClose: () => void; annotations?: Annotation[]; w?: number; h?: number }) {
  return (
    <Dialog open={!!src} onClose={onClose} title={alt} size="xl" className="lightbox">
      {src && (
        <div className="lightbox__frame">
          <img src={src} alt={alt} className="lightbox__img" />
          {annotations && w && h ? <Annotations items={annotations} w={w} h={h} /> : null}
        </div>
      )}
    </Dialog>
  );
}

/** The shot cropped to the marks (with some margin), so the thread shows what was drawn. */
function MarksCrop({ shot, annotations, onOpen }: { shot: { url: string; width: number; height: number }; annotations: Annotation[]; onOpen: () => void }) {
  const pts = annotations.flatMap((a) => a.points);
  let [x0, y0, x1, y1] = [100, 100, 0, 0];
  for (const [x, y] of pts) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
  // Margin, a minimum size, and a sane aspect.
  const m = 7;
  x0 = Math.max(0, x0 - m);
  y0 = Math.max(0, y0 - m);
  x1 = Math.min(100, x1 + m);
  y1 = Math.min(100, y1 + m);
  const minW = 36;
  if (x1 - x0 < minW) {
    const c = (x0 + x1) / 2;
    x0 = Math.max(0, Math.min(100 - minW, c - minW / 2));
    x1 = x0 + minW;
  }
  const minH = (minW * shot.width) / shot.height / 2;
  if (y1 - y0 < minH) {
    const c = (y0 + y1) / 2;
    y0 = Math.max(0, Math.min(100 - minH, c - minH / 2));
    y1 = y0 + minH;
  }
  const boxH = 104;
  const aspect = ((x1 - x0) * shot.width) / ((y1 - y0) * shot.height);
  const boxW = Math.round(Math.max(72, Math.min(232, boxH * aspect)));
  // Scale so the crop covers the box.
  const innerW = Math.max(boxW / ((x1 - x0) / 100), (boxH / ((y1 - y0) / 100)) * (shot.width / shot.height));
  const innerH = innerW * (shot.height / shot.width);
  const n = annotations.length;
  return (
    <button type="button" className="thread__marks" style={{ width: boxW, height: boxH }} onClick={onOpen} aria-label={`${plural(n, "mark")} on the screenshot: enlarge`}>
      <span className="thread__marks-inner" style={{ width: innerW, height: innerH, left: -(x0 / 100) * innerW, top: -(y0 / 100) * innerH }}>
        <img src={shot.url} alt="" />
        <Annotations items={annotations} w={shot.width} h={shot.height} />
      </span>
      <span className="thread__marks-n">
        <Icon name="pen" size={10} />
        {plural(n, "mark")}
      </span>
    </button>
  );
}

/**
 * A link that opens this comment's thread for whoever it is sent to: through the sharing tunnel when the
 * owner is on this machine (a localhost URL works for no one else), else this page's own address. `devices`:
 * the ?devices= that shows the comment's device (null: the default view does).
 */
function commentLink(number: number, publicUrl: string | null, devices: string | null): string {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  const origin = local && publicUrl ? publicUrl.replace(/\/+$/, "") : window.location.origin;
  return `${origin}${window.location.pathname}${toQueryString({ comment: number, devices })}`;
}

export function Thread({ comment, onClose, onBack, backLabel = "All comments", compact }: { comment: Comment; onClose?: () => void; onBack?: () => void; backLabel?: string; compact?: boolean }) {
  const ctx = useBoardCtx();
  const share = useShare().data;
  const comments = useComments(ctx.slug).data ?? [];
  const screen = comment.screenId ? ctx.screens.get(comment.screenId) : null;
  const detail = useScreen(ctx.slug, screen?.id ?? null).data;
  const task = latestTask(comment, ctx.tasks);
  const state = pinState(comment, task);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [choice, setChoice] = useState<SendChoice>({ kind: "new", model: null, runtimeMode: null });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; annotations?: Annotation[]; w?: number; h?: number } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const orphan = isOrphan(comment, new Set(ctx.screens.keys()));
  const tasks = comment.taskIds.map((id) => ctx.tasks[id]).filter((t): t is Task => !!t);
  const live = !!task && !["applied", "discarded", "failed", "no-changes"].includes(task.state);
  const on = screen ? screenOn(screen, comment.device ?? "") : null;
  const pinned = [on?.current, screen?.current, screen?.before].find((s) => !!s && s.id === comment.shotId) ?? null;
  const liveTask = screen && ctx.owner ? liveTaskForPin(screen.id, pinned, comments, ctx.tasks) : null;

  useEffect(() => {
    markSeen(comment);
  }, [comment]);

  // The device it was pinned on: named in the header (apps with several devices) and checked in its link.
  const app = screen ? ctx.apps.get(screen.app) : undefined;
  const device = comment.device ?? "";
  // A screen with role variants names the role too ("Desktop · as Member").
  const deviceName = app && comment.device !== null && ((app.devices?.length ?? 0) > 1 || device || hasRoleSwitch(screen?.variants)) ? variantLabel(device, app, screen?.variants, ctx.board.roles) : "";
  const linkDevices = app && comment.device !== null ? (withDevice(ctx.devices, ctx.apps.values(), app, device) ?? ctx.devices) : ctx.devices;
  const onDevice = screen ? screenOn(screen, device) : null;

  // The version it was pinned on, when older than the one on the board.
  const pinnedShot = [...(detail?.versions ?? []), ...Object.values(detail?.devices ?? {}).flatMap((d) => d.versions)].find((s) => s.id === comment.shotId) ?? null;
  const currentV = onDevice?.current?.version ?? null;
  const olderV = pinnedShot?.version && currentV && pinnedShot.version < currentV ? pinnedShot.version : null;

  const run = async (key: string, fn: () => Promise<unknown>, success?: string) => {
    setBusy(key);
    await action(fn, { success });
    setBusy(null);
  };

  const sendReply = async () => {
    const text = reply.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await replyOptimistic(ctx.slug, comment.id, text);
      setReply("");
    } catch {
      /* toasted */
    } finally {
      setSending(false);
    }
  };

  const sendToT3 = async () => {
    const target = toTarget(choice);
    if (!target) return;
    setBusy("send");
    const t = await action(() => api.sendComment(ctx.slug, comment.id, target));
    setBusy(null);
    if (t) {
      setSendOpen(false);
      toast.success(target.kind === "task" ? `Added to thread #${t.number}` : `Sent to T3 as thread #${t.number}`);
    }
  };

  const shotForMarks = pinnedShot ?? onDevice?.current ?? screen?.current ?? null;
  const canSend = ctx.owner && comment.approval === "approved" && comment.status === "open" && !live && !ctx.readOnly;

  return (
    <div className={cx("thread", compact && "thread--compact")}>
      <div className="thread__top">
        {onBack && (
          <button type="button" className="thread__back" onClick={onBack}>
            <Icon name="chevron-left" size={14} />
            {backLabel}
          </button>
        )}
        <span className={cx("thread__num", `thread__num--${state}`)}>#{comment.number || "…"}</span>
        <span className="thread__where">
          {screen ? (
            <button type="button" className="thread__screen" onClick={() => ctx.flyToScreen(screen.id, { pulse: true })} title={deviceName ? `${screen.title} on ${deviceName.toLowerCase()}` : undefined}>
              {screen.title}
              {deviceName && <span className="thread__device"> · {deviceName}</span>}
            </button>
          ) : comment.screenId ? (
            <span className="thread__gone">{comment.screenId} (gone)</span>
          ) : (
            "Board note"
          )}
        </span>
        <Badge tone={state === "try" ? "try" : state === "working" ? "agent" : state === "needs" ? "needs" : state === "error" ? "error" : state === "pending" ? "pending" : state === "resolved" ? "done" : "neutral"} live={state === "working"} size="sm">
          {state === "try" && task?.iterations.length ? `Try ${task.iterations[task.iterations.length - 1].n} ready` : PIN_STATE_LABEL[state]}
        </Badge>
        {comment.number > 0 && <CopyButton text={commentLink(comment.number, share?.state === "up" ? share.publicUrl : null, linkDevices ? formatDevices(linkDevices, ctx.apps.values()) : null)} label="Copy link to this comment" className="thread__close" />}
        {onClose && <IconButton icon="x" label="Close" size="sm" onClick={onClose} className="thread__close" />}
      </div>

      <div className="thread__scroll">
        <div className="thread__head">
          <Avatar author={comment.author} size={26} />
          <div className="thread__who">
            <span className="thread__author">{comment.author.name}</span>
            <RelativeTime date={comment.createdAt} className="thread__time" />
          </div>
        </div>
        <div className="thread__text">
          <RichText text={comment.text} />
        </div>
        {comment.target && <TargetBlock target={comment.target} />}

        {(comment.annotations.length > 0 || comment.attachments.length > 0) && (
          <div className="thread__media">
            {comment.annotations.length > 0 && shotForMarks && (
              <MarksCrop
                shot={shotForMarks}
                annotations={comment.annotations}
                onOpen={() => setLightbox({ src: shotForMarks.url, alt: `${screen?.title ?? "Screenshot"} with ${plural(comment.annotations.length, "mark")}`, annotations: comment.annotations, w: shotForMarks.width, h: shotForMarks.height })}
              />
            )}
            {comment.attachments.map((a: Attachment) => (
              <button key={a.id} type="button" className="thread__attachment" onClick={() => setLightbox({ src: a.url, alt: a.name })} aria-label={`Attachment ${a.name}: enlarge`}>
                {a.mime.startsWith("image/") ? <img src={a.url} alt="" loading="lazy" decoding="async" /> : <Icon name="file" size={18} />}
              </button>
            ))}
          </div>
        )}

        {olderV && (
          <div className="thread__older">
            <Icon name="history" size={13} />
            <span>
              Pinned on <b>v{olderV}</b>, an older screenshot.
            </span>
            <button type="button" className="board-link" onClick={() => ctx.openViewer(screen!.id, olderV, device)}>
              See v{olderV}
            </button>
          </div>
        )}
        {orphan && (
          <Callout tone="warning" icon="pin" title="Orphaned">
            Its screen ({comment.screenId}) is gone: renamed or removed from every flow.
            {ctx.owner && !ctx.readOnly && (
              <>
                {" "}
                <button type="button" className="board-link" onClick={() => setRepin(comment)}>
                  Re-pin it on a screen
                </button>
              </>
            )}
          </Callout>
        )}
        {comment.approval === "pending" && (
          <div className="thread__approval">
            <Icon name="clock" size={14} />
            <span>{ctx.owner ? `${comment.author.name}'s comment is waiting for your approval. Nothing reaches T3 until you approve it.` : "Waiting for the owner's approval."}</span>
            {ctx.owner && (
              <span className="thread__approval-actions">
                <Button size="sm" variant="primary" icon="check" loading={busy === "approve"} onClick={() => void run("approve", () => api.approveComment(ctx.slug, comment.id, "approved"), "Approved")}>
                  Approve
                </Button>
                <Button size="sm" variant="ghost" loading={busy === "reject"} onClick={() => void run("reject", () => api.approveComment(ctx.slug, comment.id, "rejected"))}>
                  Reject
                </Button>
              </span>
            )}
          </div>
        )}
        {comment.approval === "rejected" && <div className="thread__approval thread__approval--rejected">Rejected by the owner</div>}

        {tasks.length > 0 && (
          <div className="thread__tasks">
            {[...tasks].reverse().slice(0, compact ? 1 : 3).map((t) => (
              <TaskBlock key={t.id} task={t} />
            ))}
          </div>
        )}

        {comment.replies.length > 0 && (
          <ol className="thread__replies" aria-label="Replies">
            {comment.replies.map((r) => (
              <ReplyItem key={r.id} r={r} comment={comment} />
            ))}
          </ol>
        )}
        {comment.status === "resolved" && (
          <div className="thread__resolved">
            <Icon name="check-circle" size={14} />
            Resolved{comment.resolvedBy ? ` by ${comment.resolvedBy.name}` : ""} <RelativeTime date={comment.resolvedAt} />
          </div>
        )}
      </div>

      {!ctx.readOnly && ctx.canComment && (
        <div className="thread__reply">
          <MentionInput
            value={reply}
            onChange={setReply}
            label="Reply"
            minRows={1}
            maxRows={6}
            placeholder={ctx.owner && live && task ? `Reply. It also goes to thread #${task.number}` : "Reply"}
            onSubmit={sendReply}
          />
        </div>
      )}

      {sendOpen && canSend && (
        <div className="thread__send">
          <SendOptions slug={ctx.slug} choice={choice} onChoice={setChoice} />
          {screen?.current?.git.dirty && <p className="thread__send-note">The agent will start from your uncommitted state.</p>}
        </div>
      )}

      {!ctx.readOnly && (
        <div className="thread__actions">
          {ctx.canComment && (
            <Button size="sm" variant="primary" icon="comment" disabled={!reply.trim()} loading={sending} onClick={sendReply}>
              Reply
            </Button>
          )}
          {canSend &&
            (sendOpen ? (
              <SendSplitButton choice={choice} onChoice={setChoice} liveTask={liveTask} allowComment={false} busy={busy === "send"} onSend={sendToT3} />
            ) : (
              <Button
                size="sm"
                variant="secondary"
                icon="send"
                onClick={() => {
                  setChoice(liveTask ? { kind: "task", task: liveTask } : { kind: "new", model: null, runtimeMode: null });
                  setSendOpen(true);
                }}
              >
                {liveTask ? `Add to thread #${liveTask.number}` : tasks.length ? "Try again" : "Send to T3"}
              </Button>
            ))}
          <span className="thread__spacer" />
          {ctx.owner && (
            <span className="thread__owner">
              {comment.status === "open" ? (
                <Button size="sm" variant="ghost" icon="check" loading={busy === "resolve"} onClick={() => void run("resolve", () => api.resolveComment(ctx.slug, comment.id, true), "Resolved")}>
                  Resolve
                </Button>
              ) : (
                <Button size="sm" variant="ghost" icon="undo" loading={busy === "resolve"} onClick={() => void run("resolve", () => api.resolveComment(ctx.slug, comment.id, false), "Reopened")}>
                  Reopen
                </Button>
              )}
              <IconButton icon="trash" label="Delete comment" size="sm" variant="ghost" onClick={() => setConfirmDelete(true)} />
            </span>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        danger
        title={`Delete comment #${comment.number}?`}
        confirmLabel="Delete"
        busy={busy === "delete"}
        onConfirm={async () => {
          setBusy("delete");
          const ok = await action(() => api.deleteComment(ctx.slug, comment.id), { success: `Comment #${comment.number} deleted` });
          setBusy(null);
          setConfirmDelete(false);
          if (ok) onClose?.();
        }}
      >
        Its replies go too. {comment.taskIds.length ? "Its threads keep running; their tries stay reviewable." : ""}
      </ConfirmDialog>
      <Lightbox src={lightbox?.src ?? null} alt={lightbox?.alt ?? ""} annotations={lightbox?.annotations} w={lightbox?.w} h={lightbox?.h} onClose={() => setLightbox(null)} />
    </div>
  );
}
