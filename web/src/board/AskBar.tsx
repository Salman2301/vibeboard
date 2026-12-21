// The board's bottom bar: one place to ask T3 a question or start a thread on the project. Collapsed it is a pill at the
// bottom of the canvas ("Ask T3…", T); open it is a composer where anything on the board — sections,
// flows, screens, threads, comments — goes in as a chip (type @, press Attach, or use "Ask T3" on the
// board itself), plus pasted images, a model and Start.
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import type { Comment, ModelSelection, TaskContextRef } from "../../../src/shared/types";
import { api } from "../api";
import { setQuery } from "../router";
import { AskAnswer } from "../task";
import { useShortcut } from "../shell/shortcuts";
import { action, useCatalog, useComments } from "../state";
import { Button, Icon, IconButton, Kbd, ModelPicker, Select, Sheet, Spinner, TextArea, cx, isMac, plural, toast, useIsPhone, type IconName } from "../ui";
import { attachToAsk, closeAsk, detachFromAsk, initAsk, openAsk, patchAsk, resetAsk, showAnswer, useAsk, type AskKind } from "./askStore";
import { setBudget, useBoardUi } from "./boardStore";
import { useBoardCtx, type BoardCtx } from "./context";
import { thumbUrl } from "./shotImage";

/** A screen's thumbnail at chip size (the scaled image route, never the full-page PNG). */
const shotThumb = (shot: Parameters<typeof thumbUrl>[0] | null | undefined): string | null => (shot ? thumbUrl(shot, 32, 2) : null);

// ---------------------------------------------------------------- the things you can attach

type Group = TaskContextRef["kind"];

interface Option {
  ref: TaskContextRef;
  title: string;
  sub: string;
  icon: IconName;
  thumb: string | null;
  tone?: "error" | "agent" | "try";
  /** Words to search in. */
  hay: string;
}

const GROUPS: { id: Group; label: string; plural: string }[] = [
  { id: "section", label: "Section", plural: "Sections" },
  { id: "flow", label: "Flow", plural: "Flows" },
  { id: "screen", label: "Screen", plural: "Screens" },
  { id: "task", label: "Thread", plural: "Threads" },
  { id: "comment", label: "Comment", plural: "Comments" },
];

const KINDS: { id: AskKind; label: string; icon: IconName; placeholder: string; cta: string }[] = [
  { id: "question", label: "Question", icon: "comment", placeholder: "Ask about the app or its code. T3 answers and edits nothing.  Type @ to attach a screen, flow or thread", cta: "Ask" },
  { id: "ask", label: "Change", icon: "sparkle", placeholder: "Ask T3 to change, fix or build something…  Type @ to attach a screen, flow or thread", cta: "Start the change" },
  { id: "explore", label: "Explore", icon: "compass", placeholder: "Optional focus, e.g. the settings area. T3 maps the app and writes flows for it.", cta: "Start exploring" },
  { id: "new-flow", label: "New flow", icon: "plus", placeholder: "Describe the screen to reach, or the journey to it, e.g. the order confirmation after a guest checkout with a coupon", cta: "Write the flow" },
];

function useOptions(ctx: BoardCtx, comments: Comment[]): Option[] {
  return useMemo(() => {
    const out: Option[] = [];
    for (const sec of ctx.board.sections) {
      const failing = sec.lanes.filter((l) => l.flow.health.lastStatus === "failed" && !l.flow.health.needsSignIn).length;
      out.push({
        ref: { kind: "section", id: sec.app.id },
        title: sec.app.title,
        sub: `${plural(sec.lanes.length, "flow")} · ${plural(sec.lanes.reduce((n, l) => n + l.screenIds.length, 0), "screen")}${failing ? ` · ${failing} failing` : ""}`,
        icon: sec.app.platform === "web" ? "monitor" : "phone",
        thumb: null,
        hay: `${sec.app.title} ${sec.app.id} section app`,
      });
    }
    for (const sec of ctx.board.sections)
      for (const lane of sec.lanes) {
        const f = lane.flow;
        const failing = f.health.lastStatus === "failed" && !f.health.needsSignIn;
        out.push({
          ref: { kind: "flow", id: f.id },
          title: f.name,
          sub: `${failing ? "Failing · " : ""}${f.path}`,
          icon: "layers",
          thumb: null,
          tone: failing ? "error" : f.proposedBy ? "agent" : undefined,
          hay: `${f.name} ${f.path} flow ${failing ? "failing broken" : ""}`,
        });
      }
    for (const s of ctx.board.screens) {
      out.push({ ref: { kind: "screen", id: s.id }, title: s.title, sub: `@${s.id}${s.badges.includes("failing") ? " · failing" : ""}`, icon: "image", thumb: shotThumb(s.current), hay: `${s.title} ${s.id} ${s.aliases.join(" ")} screen` });
    }
    const tasks = Object.values(ctx.tasks).filter((t) => t.projectId === ctx.projectId).sort((a, b) => b.number - a.number);
    for (const t of tasks) {
      out.push({
        ref: { kind: "task", id: t.id },
        title: `#${t.number} ${t.title}`,
        sub: t.state.replace(/-/g, " ") + (t.iterations.length ? ` · ${plural(t.iterations.length, "try", "tries")}` : ""),
        icon: "sparkle",
        thumb: null,
        tone: t.state === "failed" ? "error" : t.state === "review" ? "try" : undefined,
        hay: `#${t.number} task ${t.title} ${t.state}`,
      });
    }
    for (const c of comments.filter((c) => c.approval !== "rejected").sort((a, b) => b.number - a.number)) {
      out.push({
        ref: { kind: "comment", id: c.id },
        title: `#${c.number} ${c.text.split("\n")[0].slice(0, 80)}`,
        sub: `${c.author.name}${c.screenId ? ` on @${c.screenId}` : " · note"}${c.status === "resolved" ? " · resolved" : ""}`,
        icon: "comment",
        thumb: c.screenId ? shotThumb(ctx.screens.get(c.screenId)?.current) : null,
        hay: `#${c.number} comment ${c.text} ${c.screenId ?? ""} ${c.author.name}`,
      });
    }
    return out;
  }, [ctx.board, ctx.tasks, ctx.projectId, ctx.screens, comments]);
}

const keyOf = (r: TaskContextRef) => `${r.kind}:${r.id}`;

function score(o: Option, q: string): number {
  if (!q) return 1;
  const hay = o.hay.toLowerCase();
  const title = o.title.toLowerCase();
  if (title.startsWith(q) || o.ref.id.toLowerCase().startsWith(q)) return 4;
  if (title.includes(q)) return 3;
  const words = q.split(/\s+/).filter(Boolean);
  if (words.every((w) => hay.includes(w))) return 2;
  return 0;
}

// ---------------------------------------------------------------- picker

function Picker({ options, query, onQuery, attached, onPick, onClose, inline }: { options: Option[]; query: string; onQuery?: (q: string) => void; attached: Set<string>; onPick: (o: Option) => void; onClose: () => void; inline: boolean }) {
  const [group, setGroup] = useState<Group | "all">("all");
  const [active, setActive] = useState(0);
  const q = query.trim().toLowerCase();
  const list = useMemo(() => {
    const pool = options.filter((o) => group === "all" || o.ref.kind === group);
    const scored = pool.map((o) => ({ o, s: score(o, q) })).filter((x) => x.s > 0);
    scored.sort((a, b) => b.s - a.s);
    // Without a query, a few of each kind; with one, the best matches.
    if (!q && group === "all") {
      const per = new Map<Group, number>();
      return scored.filter((x) => {
        const n = per.get(x.o.ref.kind) ?? 0;
        per.set(x.o.ref.kind, n + 1);
        return n < (x.o.ref.kind === "screen" ? 6 : 4);
      }).map((x) => x.o);
    }
    return scored.slice(0, 40).map((x) => x.o);
  }, [options, group, q]);
  useEffect(() => setActive(0), [q, group]);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (list.length ? (i + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length : 0));
    } else if ((e.key === "Enter" || e.key === "Tab") && list[active]) {
      e.preventDefault();
      onPick(list[active]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };
  // Typing "@…" in the request drives the picker from the textarea.
  useEffect(() => {
    if (!inline) return;
    const h = (e: globalThis.KeyboardEvent) => onKey(e as unknown as KeyboardEvent);
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  });

  let lastGroup: Group | null = null;
  return (
    <div className="ask-picker" role="listbox" aria-label="Attach from the board" onKeyDown={inline ? undefined : onKey}>
      {!inline && (
        <div className="ask-picker__search">
          <Icon name="search" size={14} />
          <input autoFocus value={query} onChange={(e) => onQuery?.(e.target.value)} placeholder="Search sections, flows, screens, threads, comments" aria-label="Search the board" />
          <IconButton icon="x" label="Close" size="sm" onClick={onClose} />
        </div>
      )}
      <div className="ask-picker__tabs" role="tablist" aria-label="Kinds">
        {[{ id: "all" as const, plural: "All" }, ...GROUPS].map((g) => (
          <button key={g.id} type="button" role="tab" aria-selected={group === g.id} className={cx("ask-picker__tab", group === g.id && "is-on")} onMouseDown={(e) => e.preventDefault()} onClick={() => setGroup(g.id)}>
            {g.plural}
          </button>
        ))}
      </div>
      <div className="ask-picker__list" ref={listRef}>
        {list.length === 0 ? (
          <div className="ask-picker__empty">Nothing on the board matches “{query}”.</div>
        ) : (
          list.map((o, i) => {
            const head = group === "all" && o.ref.kind !== lastGroup ? GROUPS.find((g) => g.id === o.ref.kind)?.plural : null;
            lastGroup = o.ref.kind;
            const on = attached.has(keyOf(o.ref));
            return (
              <div key={keyOf(o.ref)}>
                {head && <div className="ask-picker__group">{head}</div>}
                <div
                  role="option"
                  data-i={i}
                  aria-selected={i === active}
                  className={cx("ask-option", i === active && "is-active", on && "is-attached")}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    onPick(o);
                  }}
                  onPointerEnter={() => setActive(i)}
                >
                  <span className={cx("ask-option__icon", o.tone && `ask-option__icon--${o.tone}`, o.thumb && "ask-option__icon--thumb")}>{o.thumb ? <img src={o.thumb} alt="" loading="lazy" decoding="async" /> : <Icon name={o.icon} size={14} />}</span>
                  <span className="ask-option__text">
                    <span className="ask-option__title">{o.title}</span>
                    <span className="ask-option__sub">{o.sub}</span>
                  </span>
                  {on ? <Icon name="check" size={14} className="ask-option__check" /> : <span className="ask-option__kind">{GROUPS.find((g) => g.id === o.ref.kind)?.label}</span>}
                </div>
              </div>
            );
          })
        )}
      </div>
      <div className="ask-picker__hint">↑ ↓ to move · Enter to attach · Esc to close</div>
    </div>
  );
}

// ---------------------------------------------------------------- chips

function Chip({ option, onRemove }: { option: Option | undefined; onRemove: () => void }) {
  if (!option) return null;
  return (
    <span className={cx("ask-chip", `ask-chip--${option.ref.kind}`, option.tone && `ask-chip--${option.tone}`)} title={`${option.title} — ${option.sub}`}>
      {option.thumb ? <img src={option.thumb} alt="" className="ask-chip__thumb" /> : <Icon name={option.icon} size={12} />}
      <span className="ask-chip__label">{option.ref.kind === "screen" ? `@${option.ref.id}` : option.title}</span>
      <button type="button" className="ask-chip__x" aria-label={`Remove ${option.title}`} onClick={onRemove}>
        <Icon name="x" size={11} stroke={2.4} />
      </button>
    </span>
  );
}

// ---------------------------------------------------------------- composer

const AT = /(^|\s)@([\w#.-]*)$/;

/** New screens an explore may capture when the page has no default of its own. */
const EXPLORE_BUDGET = 20;
const BUDGETS = [5, 10, 20, 40, 80];

function Composer({ onClose }: { onClose: () => void }) {
  const ctx = useBoardCtx();
  const ask = useAsk();
  const comments = useComments(ctx.slug).data ?? [];
  const options = useOptions(ctx, comments);
  const byKey = useMemo(() => new Map(options.map((o) => [keyOf(o.ref), o])), [options]);
  const catalog = useCatalog();
  const [model, setModel] = useState<ModelSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState<{ query: string; inline: boolean } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const kind = KINDS.find((k) => k.id === ask.kind) ?? KINDS[0];
  const chosenBudget = useBoardUi((s) => s.budget);
  const budget = chosenBudget ?? ctx.page?.budget ?? EXPLORE_BUDGET;
  const attached = useMemo(() => new Set(ask.items.map(keyOf)), [ask.items]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [ask.focusAt]);

  const failing = useMemo(() => options.filter((o) => o.ref.kind === "flow" && o.tone === "error"), [options]);
  const openComments = useMemo(() => comments.filter((c) => c.status === "open" && c.approval === "approved" && !c.taskIds.some((id) => ctx.tasks[id] && !["applied", "discarded", "failed"].includes(ctx.tasks[id].state))), [comments, ctx.tasks]);

  const onText = (text: string, caret: number) => {
    patchAsk({ text });
    const m = AT.exec(text.slice(0, caret));
    setPicker(m ? { query: m[2], inline: true } : picker?.inline ? null : picker);
  };

  const pick = (o: Option) => {
    if (attached.has(keyOf(o.ref))) detachFromAsk(o.ref);
    else attachToAsk(o.ref, { open: false });
    if (picker?.inline) {
      // Drop the "@query" that opened the picker.
      const el = ref.current;
      const caret = el?.selectionStart ?? ask.text.length;
      const before = ask.text.slice(0, caret).replace(/@[\w#.-]*$/, "");
      patchAsk({ text: before + ask.text.slice(caret) });
      setPicker(null);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(before.length, before.length);
      });
    }
  };

  const upload = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    patchAsk((s) => ({ uploading: s.uploading + images.length }));
    for (const f of images) {
      try {
        const a = await api.uploadAttachment(ctx.slug, f);
        patchAsk((s) => ({ uploads: [...s.uploads, a], uploading: Math.max(0, s.uploading - 1) }));
      } catch (err) {
        patchAsk((s) => ({ uploading: Math.max(0, s.uploading - 1) }));
        toast.error(`Couldn't attach ${f.name}`, err);
      }
    }
  };

  const canStart = !busy && ask.uploading === 0 && (ask.kind === "explore" || ask.text.trim().length > 0);
  const submit = async () => {
    if (!canStart) {
      if (!ask.text.trim()) toast.warning(ask.kind === "new-flow" ? "Describe the screen or journey first" : "Say what you want first");
      return;
    }
    setBusy(true);
    const text = ask.text.trim();
    const explore = ask.kind === "explore" ? { budget, pageId: ctx.page?.id } : {};
    const t = await action(() => api.launchTask(ctx.slug, { kind: ask.kind, text: text || undefined, model, context: ask.items, attachmentIds: ask.uploads.map((u) => u.id), ...explore }));
    setBusy(false);
    if (!t) return;
    showAnswer(ask.kind === "question" ? { taskId: t.id, text, items: ask.items } : null);
    resetAsk();
    setPicker(null);
    setQuery({ panel: "tasks", task: t.number, comment: null }, { replace: false });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (picker?.inline) return; // The picker owns the arrows, Enter and Esc.
    if (e.key === "Enter" && (isMac ? e.metaKey : e.ctrlKey)) {
      e.preventDefault();
      void submit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (files.length) {
      e.preventDefault();
      void upload(files);
    }
  };

  const starters: { id: string; label: string; icon: IconName; tone?: string; run: () => void }[] = [
    ...(failing.length
      ? [{ id: "fix", label: `Fix ${plural(failing.length, "failing flow")}`, icon: "wand" as IconName, tone: "error", run: () => {
          attachToAsk(failing.map((f) => f.ref));
          patchAsk({ kind: "ask", text: ask.text || "Fix these failing flows. For each one, say whether the flow or the app was wrong." });
        } }]
      : []),
    ...(openComments.length
      ? [{ id: "comments", label: `Address ${plural(openComments.length, "open comment")}`, icon: "comment" as IconName, run: () => {
          attachToAsk(openComments.slice(0, 20).map((c) => ({ kind: "comment" as const, id: c.id })));
          patchAsk({ kind: "ask", text: ask.text || "Address these comments in one change." });
        } }]
      : []),
    { id: "explore", label: "Explore the app", icon: "compass", run: () => patchAsk({ kind: "explore" }) },
    { id: "new-flow", label: "Write a new flow", icon: "plus", run: () => patchAsk({ kind: "new-flow" }) },
  ];
  const empty = !ask.text.trim() && !ask.items.length && !ask.uploads.length;

  return (
    <div
      className={cx("ask-card", dragOver && "is-drop")}
      role="dialog"
      aria-label="Ask T3"
      onDragOver={(e: DragEvent) => {
        if ([...e.dataTransfer.items].some((i) => i.kind === "file")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e: DragEvent) => {
        e.preventDefault();
        setDragOver(false);
        void upload([...e.dataTransfer.files]);
      }}
    >
      {picker && (
        <Picker
          options={options}
          query={picker.query}
          onQuery={(q) => setPicker({ query: q, inline: false })}
          inline={picker.inline}
          attached={attached}
          onPick={pick}
          onClose={() => {
            setPicker(null);
            ref.current?.focus();
          }}
        />
      )}
      <div className="ask-card__head">
        <span className="ask-card__spark" aria-hidden="true">
          <Icon name="sparkle" size={14} />
        </span>
        <div className="ask-kinds" role="radiogroup" aria-label="Kind">
          {KINDS.map((k) => (
            <button key={k.id} type="button" role="radio" aria-checked={ask.kind === k.id} className={cx("ask-kinds__item", ask.kind === k.id && "is-on")} onClick={() => patchAsk({ kind: k.id })}>
              <Icon name={k.icon} size={13} />
              {k.label}
            </button>
          ))}
        </div>
        <span className="ask-card__project">in {ctx.board.project.name}</span>
        <IconButton icon="x" label="Close (Esc)" size="sm" onClick={onClose} />
      </div>

      {(ask.items.length > 0 || ask.uploads.length > 0 || ask.uploading > 0) && (
        <div className="ask-chips" aria-label="Attached">
          {ask.items.map((r) => (
            <Chip key={keyOf(r)} option={byKey.get(keyOf(r))} onRemove={() => detachFromAsk(r)} />
          ))}
          {ask.uploads.map((u) => (
            <span key={u.id} className="ask-chip ask-chip--file" title={u.name}>
              <img src={u.url} alt="" className="ask-chip__thumb" />
              <span className="ask-chip__label">{u.name}</span>
              <button type="button" className="ask-chip__x" aria-label={`Remove ${u.name}`} onClick={() => patchAsk((s) => ({ uploads: s.uploads.filter((x) => x.id !== u.id) }))}>
                <Icon name="x" size={11} stroke={2.4} />
              </button>
            </span>
          ))}
          {ask.uploading > 0 && (
            <span className="ask-chip ask-chip--file">
              <Spinner size={12} /> Uploading…
            </span>
          )}
        </div>
      )}

      <TextArea
        ref={ref}
        label="What should T3 do?"
        hideLabel
        className="ask-card__input"
        value={ask.text}
        placeholder={kind.placeholder}
        minRows={2}
        maxRows={10}
        onChange={(e) => onText(e.target.value, e.target.selectionStart ?? e.target.value.length)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={() => setTimeout(() => setPicker((p) => (p?.inline ? null : p)), 150)}
      />

      {empty && (
        <div className="ask-starters" aria-label="Starters">
          {starters.map((s) => (
            <button key={s.id} type="button" className={cx("ask-starter", s.tone && `ask-starter--${s.tone}`)} onClick={s.run}>
              <Icon name={s.icon} size={13} />
              {s.label}
            </button>
          ))}
        </div>
      )}

      <div className="ask-card__foot">
        <Button size="sm" variant="ghost" icon="paperclip" onClick={() => setPicker(picker && !picker.inline ? null : { query: "", inline: false })} pressed={!!picker && !picker.inline}>
          Attach
        </Button>
        <IconButton icon="image" label="Attach an image" size="sm" onClick={() => fileRef.current?.click()} />
        <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => (void upload([...(e.target.files ?? [])]), (e.target.value = ""))} />
        <ModelPicker size="sm" value={model} onChange={setModel} catalog={catalog} allowDefault defaultLabel="T3 default" placement="top-start" label="Model for this thread" />
        {ask.kind === "explore" && (
          <Select
            size="sm"
            label="New screens"
            hideLabel
            title="New screens this explore may capture (agent time is not capped)"
            value={String(budget)}
            onChange={(e) => setBudget(Number(e.target.value) === ctx.page?.budget ? null : Number(e.target.value))}
            options={[...new Set([...BUDGETS, budget])].sort((a, b) => a - b).map((n) => ({ value: String(n), label: `Up to ${n} new screens` }))}
            className="ask-card__budget"
          />
        )}
        <span className="ask-card__spacer" />
        <span className="ask-card__hint">
          <Kbd keys="@" tone="subtle" /> attach · <Kbd keys="mod+enter" tone="subtle" /> start
        </span>
        <Button size="sm" variant="primary" icon="send" loading={busy} disabled={!canStart} onClick={() => void submit()}>
          {kind.cta}
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the dock

export function AskBar() {
  const ctx = useBoardCtx();
  const open = useAsk((s) => s.open);
  const count = useAsk((s) => s.items.length + s.uploads.length);
  const hasText = useAsk((s) => s.text.trim().length > 0);
  const phone = useIsPhone();
  const enabled = ctx.owner && !ctx.readOnly;
  useEffect(() => initAsk(ctx.slug), [ctx.slug]);
  useShortcut("t", () => openAsk(), { description: "Ask T3", group: "Board", enabled: enabled && !open });
  if (!enabled) return null;
  const answer = <Answer />;

  const pill: ReactNode = (
    <button type="button" className={cx("ask-pill on-ink", phone && "ask-pill--phone", (count > 0 || hasText) && "ask-pill--draft")} onClick={() => openAsk()} aria-label="Ask T3" aria-keyshortcuts="t">
      <span className="ask-pill__spark" aria-hidden="true">
        <Icon name="sparkle" size={15} />
      </span>
      {!phone && <span className="ask-pill__text">{hasText ? "Continue your draft…" : "Ask T3 a question, or for a change…"}</span>}
      {count > 0 && <span className="ask-pill__count">{count}</span>}
      {!phone && <Kbd keys="t" tone="subtle" />}
    </button>
  );

  if (phone) {
    return (
      <>
        {!open && pill}
        {answer}
        <Sheet open={open} onClose={closeAsk} title="Ask T3" height="auto">
          {open && <Composer onClose={closeAsk} />}
        </Sheet>
      </>
    );
  }
  return (
    <div className={cx("ask-dock", open && "ask-dock--open")}>
      {answer}
      {open ? <Composer onClose={closeAsk} /> : pill}
    </div>
  );
}

/** The answer popover of the last question asked from the bar. */
function Answer() {
  const ctx = useBoardCtx();
  const answer = useAsk((s) => s.answer);
  if (!answer) return null;
  const open = (n: number) => setQuery({ panel: "tasks", task: n, comment: null }, { replace: false });
  return (
    <AskAnswer
      taskId={answer.taskId}
      onClose={() => showAnswer(null)}
      onOpen={(t) => {
        showAnswer(null);
        open(t.number);
      }}
      onMakeChange={async (t) => {
        const text = answer.text || t.title;
        const change = await action(() => api.launchTask(ctx.slug, { kind: "ask", text, context: answer.items }), { error: "Couldn't start the change" });
        if (!change) return;
        showAnswer(null);
        open(change.number);
      }}
    />
  );
}

/** "Ask T3" buttons on the board: attach this item to the bottom bar. */
export function AskButton({ refs, label, className, size = "sm", text }: { refs: TaskContextRef | TaskContextRef[]; label: string; className?: string; size?: "sm" | "xs"; text?: string }) {
  return (
    <button
      type="button"
      className={cx("ask-btn", size === "xs" && "ask-btn--xs", "nodrag", "nopan", className)}
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        attachToAsk(refs);
      }}
    >
      <Icon name="sparkle" size={size === "xs" ? 11 : 13} />
      {text && <span>{text}</span>}
    </button>
  );
}
