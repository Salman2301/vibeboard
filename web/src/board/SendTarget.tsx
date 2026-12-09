// Where a comment goes: just saved, a new T3 thread (model · variant, runtime mode), an
// existing thread of the screen ("Add to thread #A") or an existing T3 thread of the project.
import { useEffect, useState } from "react";
import type { ModelSelection, RuntimeMode, Task, ThreadInfo } from "../../../src/shared/types";
import { api, type SendTarget } from "../api";
import { useCatalog } from "../state";
import { Icon, MenuList, ModelPicker, Popover, Select, Spinner, cx, type MenuItem } from "../ui";

export type SendChoice =
  | { kind: "comment" }
  | { kind: "new"; model: ModelSelection | null; runtimeMode: RuntimeMode | null }
  | { kind: "task"; task: Task }
  | { kind: "thread"; threadId: string | null };

export const RUNTIME_MODES: { value: string; label: string }[] = [
  { value: "", label: "Default access" },
  { value: "approval-required", label: "Ask before edits" },
  { value: "auto-accept-edits", label: "Accept edits" },
  { value: "auto", label: "Auto" },
  { value: "full-access", label: "Full access" },
];

export function choiceLabel(c: SendChoice): string {
  switch (c.kind) {
    case "comment":
      return "Comment";
    case "new":
      return "Send to T3";
    case "task":
      return `Add to thread #${c.task.number}`;
    case "thread":
      return "Send to thread";
  }
}

export function toTarget(c: SendChoice): SendTarget | null {
  switch (c.kind) {
    case "comment":
      return null;
    case "new":
      return { kind: "new", model: c.model, runtimeMode: c.runtimeMode };
    case "task":
      return { kind: "task", taskId: c.task.id };
    case "thread":
      return c.threadId ? { kind: "thread", threadId: c.threadId } : null;
  }
}

/** The project's T3 threads, loaded when first needed. */
function useThreads(slug: string, enabled: boolean): { threads: ThreadInfo[] | null; error: string | null } {
  const [state, setState] = useState<{ threads: ThreadInfo[] | null; error: string | null }>({ threads: null, error: null });
  useEffect(() => {
    if (!enabled || state.threads) return;
    let alive = true;
    api.t3Threads(slug).then(
      (threads) => alive && setState({ threads, error: null }),
      (err: unknown) => alive && setState({ threads: [], error: err instanceof Error ? err.message : "Couldn't load threads" }),
    );
    return () => {
      alive = false;
    };
  }, [slug, enabled, state.threads]);
  return state;
}

/** The split-button menu: the main action runs `onSend`, the chevron picks the target. */
export function SendSplitButton({
  choice,
  onChoice,
  liveTask,
  allowComment = true,
  commentHint,
  busy,
  disabled,
  onSend,
}: {
  choice: SendChoice;
  onChoice: (c: SendChoice) => void;
  liveTask: Task | null;
  allowComment?: boolean;
  /** The keys that save a comment only, shown on its menu item. */
  commentHint?: string;
  busy?: boolean;
  disabled?: boolean;
  onSend: () => void;
}) {
  const items: MenuItem[] = [
    ...(allowComment ? [{ id: "comment", label: "Comment only", hint: commentHint ? `Save it on the board · ${commentHint}` : "Save it on the board for now", icon: "comment" as const, checked: choice.kind === "comment", onSelect: () => onChoice({ kind: "comment" }) }] : []),
    { id: "new", label: "Send to T3", hint: "A new T3 thread, forked from this exact shot", icon: "send", checked: choice.kind === "new", onSelect: () => onChoice({ kind: "new", model: null, runtimeMode: null }) },
    ...(liveTask
      ? [{ id: "task", label: `Add to thread #${liveTask.number}`, hint: `Forwarded to its thread: ${liveTask.title}`, icon: "plus" as const, checked: choice.kind === "task", onSelect: () => onChoice({ kind: "task", task: liveTask }) }]
      : []),
    { id: "thread", label: "Existing T3 thread…", hint: "One of this project's T3 threads", icon: "link", checked: choice.kind === "thread", onSelect: () => onChoice({ kind: "thread", threadId: null }) },
  ];
  const primary = choice.kind !== "comment";
  return (
    <div className={cx("split-button", primary && "split-button--agent")}>
      <button type="button" className="split-button__main" onClick={onSend} disabled={disabled || busy}>
        {busy ? <Spinner size={14} /> : <Icon name={choice.kind === "comment" ? "comment" : "send"} size={14} />}
        {choiceLabel(choice)}
      </button>
      <Popover
        title="Where it goes"
        role="menu"
        placement="top-end"
        width={300}
        className="menu send-menu"
        trigger={(p) => (
          <button {...p} type="button" className="split-button__menu" aria-label="Choose where it goes" disabled={busy}>
            <Icon name="chevron-down" size={14} />
          </button>
        )}
      >
        {(close) => <MenuList items={items} onDone={close} label="Where it goes" />}
      </Popover>
    </div>
  );
}

/** Options for the chosen target: model + runtime mode for a new thread, or the thread picker. */
export function SendOptions({ slug, choice, onChoice }: { slug: string; choice: SendChoice; onChoice: (c: SendChoice) => void }) {
  const catalog = useCatalog();
  const { threads, error } = useThreads(slug, choice.kind === "thread");
  if (choice.kind === "new") {
    return (
      <div className="send-options">
        <ModelPicker value={choice.model} onChange={(model) => onChoice({ ...choice, model })} catalog={catalog} allowDefault defaultLabel="T3 default" size="sm" placement="top-start" label="Model" />
        <Select
          label="Runtime mode"
          hideLabel
          size="sm"
          value={choice.runtimeMode ?? ""}
          options={RUNTIME_MODES}
          onChange={(e) => onChoice({ ...choice, runtimeMode: (e.target.value || null) as RuntimeMode | null })}
          className="send-options__mode"
        />
      </div>
    );
  }
  if (choice.kind === "thread") {
    if (!threads) {
      return (
        <div className="send-options send-options--loading">
          <Spinner size={14} /> Loading T3 threads…
        </div>
      );
    }
    return (
      <div className="send-options">
        <Select
          label="T3 thread"
          hideLabel
          size="sm"
          value={choice.threadId ?? ""}
          onChange={(e) => onChoice({ kind: "thread", threadId: e.target.value || null })}
          options={[{ value: "", label: error ? "Couldn't load threads" : threads.length ? "Pick a thread…" : "No threads in this project yet" }, ...threads.map((t) => ({ value: t.threadId, label: `${t.title ?? t.threadId}${t.state === "working" ? " · working" : ""}` }))]}
          className="send-options__thread"
        />
      </div>
    );
  }
  return null;
}
