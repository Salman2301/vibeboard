// The conversation of a thread: its T3 messages, live (task.message, plus a reload at most once a second when the
// thread's latest message or active run moves), a "Jump to latest" button when scrolled up, the "Working · 3m 12s ·
// editing x" footer while the agent works, and a composer (api.sayToTask).
//   <Conversation task={task} />                     full, with the composer
//   <Conversation task={task} compact readOnly />    the answer popover (no composer, no footer)
import { memo, useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import type { Task, ThreadMessage } from "../../../src/shared/types";
import { api } from "../api";
import { action, loadTaskMessages, useTaskMessages } from "../state";
import { Avatar, Button, ErrorState, Icon, Kbd, RelativeTime, SkeletonText, TextArea, cx } from "../ui";
import { RichText } from "./RichText";
import { activityLine } from "./stationText";

/** Reload the messages when the thread's latest message or active run moves, at most once a second. */
function useLiveReload(task: Task): void {
  const mark = `${task.thread?.latestMessage?.updatedAt ?? ""}|${task.thread?.activeRunId ?? ""}`;
  const last = useRef(0);
  const first = useRef(mark);
  useEffect(() => {
    if (!task.threadId || mark === first.current) return;
    first.current = mark;
    const wait = Math.max(0, last.current + 1000 - Date.now());
    const t = setTimeout(() => {
      last.current = Date.now();
      void loadTaskMessages(task.id);
    }, wait);
    return () => clearTimeout(t);
  }, [mark, task.id, task.threadId]);
}

/** Date.now(), every second while `on`. */
function useSeconds(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

function WorkingFooter({ task }: { task: Task }) {
  const working = task.thread?.state === "working" || task.state === "working";
  const now = useSeconds(working);
  const footer = activityLine(task, now);
  if (!footer) return null;
  return (
    <div className="convo__footer" role="status" title={footer}>
      <span className="working-dot" aria-hidden="true" />
      <span className="convo__footer-text">{footer}</span>
    </div>
  );
}

export function Conversation({ task, className, compact, readOnly, composerRef }: { task: Task; className?: string; compact?: boolean; readOnly?: boolean; composerRef?: Ref<HTMLTextAreaElement> }) {
  const msgs = useTaskMessages(task.id);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [unseen, setUnseen] = useState(0);
  const list = msgs.data ?? [];
  const lastText = list.at(-1)?.text.length ?? 0;
  const seenCount = useRef(list.length);
  useLiveReload(task);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (stick.current) {
      el.scrollTop = el.scrollHeight;
      seenCount.current = list.length;
      setUnseen(0);
    } else if (list.length > seenCount.current) setUnseen(list.length - seenCount.current);
    else if (lastText) setUnseen((n) => Math.max(n, 1));
  }, [list.length, lastText]);

  const jump = () => {
    const el = listRef.current;
    if (!el) return;
    stick.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    seenCount.current = list.length;
    setUnseen(0);
  };

  const agentName = task.thread?.modelLabel?.split(" ")[0] ?? "Agent";

  return (
    <section className={cx("convo", compact && "convo--compact", className)} aria-label="Conversation">
      <div className="convo__scroll">
        <div
          className="convo__list"
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            if (stick.current && unseen) {
              seenCount.current = list.length;
              setUnseen(0);
            }
          }}
          aria-live="polite"
          aria-busy={msgs.loading}
        >
          {msgs.loading ? (
            <div className="convo__loading">
              <SkeletonText lines={3} />
              <SkeletonText lines={2} />
            </div>
          ) : msgs.status === "error" && !msgs.data ? (
            <ErrorState title="Couldn't load the conversation" error={msgs.error} onRetry={msgs.reload} size="compact" />
          ) : list.length === 0 ? (
            <p className="convo__empty">{task.threadId ? "The agent's messages stream in here." : "The conversation starts once T3 has the thread."}</p>
          ) : (
            list.map((m) => <Message key={m.id} m={m} agentName={agentName} />)
          )}
        </div>
        {unseen > 0 && (
          <button type="button" className="convo__jump" onClick={jump}>
            <Icon name="chevron-down" size={13} />
            Jump to latest{unseen > 1 ? ` (${unseen} new)` : ""}
          </button>
        )}
      </div>
      {!compact && <WorkingFooter task={task} />}
      {!readOnly && <Composer task={task} inputRef={composerRef} />}
    </section>
  );
}

const Message = memo(function Message({ m, agentName }: { m: ThreadMessage; agentName: string }) {
  if (m.role === "system")
    return (
      <div className="msg msg--system">
        <RichText text={m.text} />
        <RelativeTime date={m.createdAt} className="msg__time" />
      </div>
    );
  const fromVibeBoard = m.role === "user" && m.text.startsWith("(vibeboard)");
  const agent = m.role === "assistant";
  const text = fromVibeBoard ? m.text.replace(/^\(vibeboard\)\s*/, "") : m.text;
  return (
    <article className={cx("msg", agent ? "msg--agent" : "msg--user", fromVibeBoard && "msg--vibeboard")}>
      <header className="msg__head">
        <Avatar
          author={{
            kind: agent ? "agent" : fromVibeBoard ? "system" : "owner",
            name: agent ? agentName : fromVibeBoard ? "vibeboard" : "You",
          }}
          size={20}
        />
        <span className="msg__who">{agent ? agentName : fromVibeBoard ? "vibeboard" : "You"}</span>
        {m.streaming ? <span className="msg__typing">writing…</span> : <RelativeTime date={m.createdAt} className="msg__time" />}
      </header>
      <RichText text={text} className={cx("msg__body", m.streaming && "is-streaming")} />
    </article>
  );
});

/** The composer's Send is the primary button unless a try waits for review (then Apply is). */
function Composer({ task, inputRef }: { task: Task; inputRef?: Ref<HTMLTextAreaElement> }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const disabled = !task.threadId || ["applied", "discarded", "applying"].includes(task.state);
  const send = async () => {
    const t = text.trim();
    if (!t || busy || disabled) return;
    setBusy(true);
    const ok = await action(() => api.sayToTask(task.id, t));
    setBusy(false);
    if (ok !== null) setText("");
  };
  useEffect(() => {
    if (!disabled) return;
    setText("");
  }, [disabled]);
  return (
    <form
      className="convo__composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <TextArea
        ref={inputRef}
        label="Message the agent"
        hideLabel
        minRows={1}
        maxRows={8}
        placeholder={disabled ? (task.threadId ? "This thread is closed" : "Waiting for T3…") : task.iterations.length ? "Ask for another try: “bolder”, “keep the old colour”…" : "Message the agent…"}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
        }}
        disabled={disabled}
      />
      <div className="convo__send">
        <span className="convo__hint">
          <Kbd keys="mod+enter" /> to send
        </span>
        <Button type="submit" size="sm" variant={task.state === "review" ? "secondary" : "primary"} icon="send" loading={busy} disabled={disabled || !text.trim()}>
          Send
        </Button>
      </div>
    </form>
  );
}
