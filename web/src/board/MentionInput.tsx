// A textarea with @-mention autocomplete: screens (with thumbnails), "@screen v2", "@task#3".
import { useId, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type KeyboardEvent } from "react";
import { Portal, TextArea, cx, isMac } from "../ui";
import { useBoardCtx } from "./context";
import { thumbUrl } from "./shotImage";

interface Suggestion {
  key: string;
  insert: string;
  title: string;
  sub: string;
  thumb: string | null;
  kind: "screen" | "version" | "task";
  /** Version entries: which one. */
  v?: number;
}

export interface MentionInputProps {
  value: string;
  onChange: (v: string) => void;
  label: string;
  placeholder?: string;
  onSubmit?: () => void;
  onPasteFiles?: (files: File[]) => void;
  autoFocus?: boolean;
  minRows?: number;
  maxRows?: number;
  disabled?: boolean;
  className?: string;
}

const TRIGGER = /(^|[^\w@/-])@([a-z0-9#-]*)$/i;

export function MentionInput({ value, onChange, label, placeholder, onSubmit, onPasteFiles, autoFocus, minRows = 3, maxRows = 10, disabled, className }: MentionInputProps) {
  const ctx = useBoardCtx();
  const ref = useRef<HTMLTextAreaElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const listId = useId();

  const all = useMemo<Suggestion[]>(() => {
    const screens: Suggestion[] = ctx.board.screens.map((s) => ({
      key: `s:${s.id}`,
      insert: `@${s.id} `,
      title: s.title,
      sub: `@${s.id}${s.versions > 1 ? ` · ${s.versions} versions` : ""}`,
      thumb: s.current ? thumbUrl(s.current, 32, 2) : null,
      kind: "screen",
    }));
    // Older versions ("@screen v2"), listed right after their screen when it matches.
    const versions: Suggestion[] = ctx.board.screens.flatMap((s) =>
      Array.from({ length: Math.max(0, s.versions - 1) }, (_, i) => s.versions - 1 - i).map((v) => ({
        key: `v:${s.id}:${v}`,
        insert: `@${s.id} v${v} `,
        title: `${s.title} v${v}`,
        sub: `@${s.id} v${v} · an older version`,
        thumb: s.current ? thumbUrl(s.current, 32, 2) : null,
        kind: "version" as const,
        v,
      })),
    );
    const tasks: Suggestion[] = Object.values(ctx.tasks)
      .filter((t) => t.projectId === ctx.projectId)
      .sort((a, b) => b.number - a.number)
      .map((t) => ({ key: `t:${t.id}`, insert: `@task#${t.number} `, title: `Thread #${t.number}`, sub: t.title, thumb: null, kind: "task" }));
    return [...screens, ...versions, ...tasks];
  }, [ctx.board.screens, ctx.tasks, ctx.projectId]);

  const items = useMemo(() => {
    if (query === null) return [];
    const q = query.toLowerCase().replace(/^#/, "task#");
    const isTask = q.startsWith("task") || q.startsWith("#");
    const words = q.replace(/-/g, " ").split(/\s+/).filter(Boolean);
    const scored = all
      .filter((s) => (isTask ? s.kind === "task" && (s.title.toLowerCase().replace(" #", "#").startsWith(q) || q === "task" || q === "task#") : true))
      .map((s) => {
        if (s.kind === "version" && q.length < 2) return { s, score: 0 };
        if (!q || isTask) return { s, score: 1 };
        const id = s.insert.slice(1).trim().replace(/ v\d+$/, "");
        const title = s.title.toLowerCase();
        let score = 0;
        if (id.startsWith(q)) score = 4;
        else if (id.includes(q)) score = 3;
        else if (words.every((w) => title.includes(w))) score = 2;
        else if (s.sub.toLowerCase().includes(q)) score = 1;
        // A screen's versions sort right after it.
        if (s.kind === "version" && score > 0) score -= 0.5;
        return { s, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || (a.s.kind === b.s.kind ? 0 : a.s.kind === "screen" ? -1 : 1));
    return scored.slice(0, 7).map((x) => x.s);
  }, [all, query]);

  const update = (text: string, caret: number) => {
    const m = TRIGGER.exec(text.slice(0, caret));
    setQuery(m ? m[2] : null);
    setActive(0);
  };

  const pick = (s: Suggestion) => {
    const el = ref.current;
    if (!el) return;
    const caret = el.selectionStart ?? value.length;
    const before = value.slice(0, caret).replace(/@([a-z0-9#-]*)$/i, "");
    const next = before + s.insert + value.slice(caret);
    onChange(next);
    setQuery(null);
    const pos = (before + s.insert).length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (query !== null && items.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((i) => (i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(items[active]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setQuery(null);
        return;
      }
    }
    if (e.key === "Enter" && (isMac ? e.metaKey : e.ctrlKey)) {
      e.preventDefault();
      onSubmit?.();
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!onPasteFiles) return;
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (files.length) {
      e.preventDefault();
      onPasteFiles(files);
    }
  };

  const open = query !== null && items.length > 0;
  // The list lives in the layer root (position: fixed) so scrolling panels don't clip it.
  let listStyle: CSSProperties | undefined;
  if (open && wrap.current) {
    const r = wrap.current.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    listStyle = below > 250 || below > r.top ? { left: r.left, width: r.width, top: r.bottom + 4 } : { left: r.left, width: r.width, bottom: window.innerHeight - r.top + 4 };
  }
  return (
    <div ref={wrap} className={cx("mention-input", className)}>
      <TextArea
        ref={ref}
        label={label}
        hideLabel
        value={value}
        placeholder={placeholder}
        minRows={minRows}
        maxRows={maxRows}
        disabled={disabled}
        autoFocus={autoFocus}
        data-autofocus={autoFocus ? "" : undefined}
        onChange={(e) => {
          onChange(e.target.value);
          update(e.target.value, e.target.selectionStart ?? e.target.value.length);
        }}
        onKeyDown={onKeyDown}
        onKeyUp={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") update(value, e.currentTarget.selectionStart ?? 0);
        }}
        onBlur={() => setTimeout(() => setQuery(null), 120)}
        onPaste={onPaste}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
      />
      {open && (
        <Portal>
        <div className="mention-list" role="listbox" id={listId} aria-label="Mention a screen or a task" style={listStyle}>
          {items.map((s, i) => (
            <div
              key={s.key}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={cx("mention-list__item", i === active && "is-active")}
              onPointerDown={(e) => {
                e.preventDefault();
                pick(s);
              }}
              onPointerEnter={() => setActive(i)}
            >
              {s.kind !== "task" ? (
                <span className="mention-list__thumb">
                  {s.thumb && <img src={s.thumb} alt="" loading="lazy" decoding="async" />}
                  {s.kind === "version" && <span className="mention-list__v">v{s.v}</span>}
                </span>
              ) : (
                <span className="mention-list__thumb mention-list__thumb--task">#</span>
              )}
              <span className="mention-list__text">
                <span className="mention-list__title">{s.title}</span>
                <span className="mention-list__sub">{s.sub}</span>
              </span>
            </div>
          ))}
          <div className="mention-list__hint">↑ ↓ to pick · Enter or Tab to add · Esc to close</div>
        </div>
        </Portal>
      )}
    </div>
  );
}
