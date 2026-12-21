// Renders a design node tree as real DOM (decision 1 of docs/plans/design-canvas.md: flexbox is auto layout, what you
// see is what the HTML export shows). One memoized component per node: thanks to structural sharing in the store,
// an edit re-renders only the path from the frame's root to the changed node. Every element carries data-nid (hit
// testing and measuring) and is inert: no focus, no links, no form submits. Hidden nodes are not drawn; locked nodes
// let clicks through (CSS). svg markup is sanitized before it reaches innerHTML; image sources are checked.
import { createElement, memo, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import type { DesignNode, DesignTextSpan } from "../../../../src/shared/design";
import { useDesign } from "../store";
import { iconMarkup, safeImageSrc, sanitizeSvgMarkup, svgRootProps } from "../svg";
import { abandonEditing, commitText } from "../text";

/** "\n" as <br>: the pieces never contain a newline, so white-space: pre does not double them. */
function lines(text: string, keyBase = ""): ReactNode[] {
  const parts = text.split("\n");
  const out: ReactNode[] = [];
  parts.forEach((p, i) => {
    if (i > 0) out.push(<br key={`${keyBase}br${i}`} />);
    if (p) out.push(p);
  });
  return out;
}

function spanNodes(spans: DesignTextSpan[]): ReactNode[] {
  return spans.map((s, i) => createElement(s.href ? "a" : "span", { key: i, style: withFontFallback(s.style as CSSProperties | undefined) }, ...lines(s.text, `${i}-`)));
}

const GENERIC_FONT = /(^|,)\s*(serif|sans-serif|monospace|system-ui|cursive|fantasy|math|emoji|ui-[a-z-]+)\s*(,|$)/i;

/** A font family without a generic fallback gets one (a missing web font must not fall back to Times). */
function withFontFallback<T extends CSSProperties | undefined>(style: T): T {
  const ff = style?.fontFamily;
  if (typeof ff !== "string" || !ff.trim() || GENERIC_FONT.test(ff)) return style;
  const generic = /mono|code|courier/i.test(ff) ? "ui-monospace, monospace" : /serif|georgia|times|garamond|playfair|merriweather|lora/i.test(ff) && !/sans/i.test(ff) ? "serif" : "system-ui, sans-serif";
  return { ...style, fontFamily: `${ff}, ${generic}` } as T;
}

const VOID_TAGS = new Set(["hr", "img", "input"]);

/** Attributes that keep a rendered element inert on the canvas. */
function inertProps(tag: string): Record<string, unknown> {
  if (tag === "button") return { type: "button", tabIndex: -1 };
  if (tag === "a") return { role: "presentation" };
  if (tag === "form") return { onSubmit: (e: Event) => e.preventDefault() };
  if (tag === "label") return { htmlFor: undefined };
  return {};
}

function baseProps(node: DesignNode, style: CSSProperties): Record<string, unknown> {
  return {
    "data-nid": node.id,
    "data-locked": node.locked ? "" : undefined,
    style,
    ...inertProps(node.tag),
  };
}

export interface NodeViewProps {
  node: DesignNode;
  /** The frame root: its size follows the frame's. */
  rootW?: number;
  rootH?: number;
}

export const NodeView = memo(function NodeView({ node, rootW, rootH }: NodeViewProps) {
  if (node.hidden) return null;
  const style = withFontFallback((rootW !== undefined ? { ...node.style, width: `${rootW}px`, height: `${rootH}px`, position: "relative", left: undefined, top: undefined, right: undefined, bottom: undefined, margin: 0 } : node.style) as CSSProperties);
  switch (node.type) {
    case "text":
      return <TextNode node={node} style={style} />;
    case "image":
      return safeImageSrc(node.src) ? (
        <img {...(baseProps(node, style) as object)} src={node.src} alt={node.alt ?? ""} draggable={false} />
      ) : (
        <div {...(baseProps(node, { ...style }) as object)} className="dz-img-missing" aria-label={node.alt ?? "Image"} />
      );
    case "icon": {
      const markup = iconMarkup(node.icon) ?? iconMarkup("square");
      const size = { width: style.width ?? "24px", height: style.height ?? "24px", display: style.display ?? "block", flexShrink: style.flexShrink ?? 0 };
      return (
        <svg
          {...(baseProps(node, { ...style, ...size }) as object)}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={node.style.strokeWidth ?? "2"}
          strokeLinecap="round"
          strokeLinejoin="round"
          dangerouslySetInnerHTML={{ __html: markup ?? "" }}
        />
      );
    }
    case "svg":
      return <SvgNode node={node} style={style} />;
    case "input": {
      const a = node.attrs ?? {};
      const props = { ...baseProps(node, style), tabIndex: -1, readOnly: true };
      if (node.tag === "textarea") return <textarea {...(props as object)} placeholder={a.placeholder} value={a.value ?? ""} onChange={noop} />;
      if (node.tag === "select")
        return (
          <select {...(props as object)} value="v" onChange={noop}>
            <option value="v">{a.value || a.placeholder || ""}</option>
          </select>
        );
      return <input {...(props as object)} type={safeInputType(a.inputType)} placeholder={a.placeholder} value={a.value ?? ""} onChange={noop} />;
    }
    default: {
      // box
      const tag = node.tag || "div";
      if (VOID_TAGS.has(tag)) return createElement(tag === "hr" ? "hr" : "div", baseProps(node, style));
      const kids = node.children?.length ? node.children.map((c) => <NodeView key={c.id} node={c} />) : node.text ? <BoxText node={node} /> : null;
      return createElement(tag, baseProps(node, style), kids);
    }
  }
});

const noop = () => {};

function safeInputType(t: string | undefined): string {
  return t && ["text", "email", "password", "search", "tel", "url", "number", "date", "time", "checkbox", "radio", "range", "color"].includes(t) ? t : "text";
}

/** A box drawn as text (a button with a label): editable in place like a text node. */
function BoxText({ node }: { node: DesignNode }) {
  return <>{lines(node.text ?? "")}</>;
}

function TextNode({ node, style }: { node: DesignNode; style: CSSProperties }) {
  const editing = useDesign((s) => s.editing === node.id);
  const tag = node.tag || "p";
  if (editing) return <TextEditor node={node} style={style} tag={tag} />;
  const content = node.spans?.length ? spanNodes(node.spans) : lines(node.text ?? "");
  return createElement(tag, baseProps(node, style), ...content);
}

/** The text node as a plain-text contentEditable while it is edited. Esc, ⌘Enter and blur commit. */
function TextEditor({ node, style, tag }: { node: DesignNode; style: CSSProperties; tag: string }) {
  const ref = useRef<HTMLElement | null>(null);
  const done = useRef(false);
  const alive = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    alive.current = true;
    el.innerText = node.spans?.length ? node.spans.map((s) => s.text).join("") : (node.text ?? "");
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    return () => {
      // StrictMode unmounts and mounts again at once: only a real unmount abandons the edit.
      alive.current = false;
      setTimeout(() => {
        if (!alive.current && !done.current) abandonEditing(node.id);
      }, 0);
    };
    // Mount only: the DOM owns the text while it is edited.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const commit = () => {
    if (done.current || !ref.current) return;
    done.current = true;
    commitText(node.id, ref.current.innerText);
  };
  return createElement(tag, {
    ...baseProps(node, { ...style, outline: "none", cursor: "text", userSelect: "text", WebkitUserSelect: "text", minWidth: "1px" }),
    ref,
    className: "dz-text-editing",
    contentEditable: "plaintext-only",
    suppressContentEditableWarning: true,
    spellCheck: false,
    onKeyDown: (e: KeyboardEvent & { nativeEvent: KeyboardEvent }) => {
      e.stopPropagation();
      if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
        e.preventDefault();
        commit();
      }
    },
    onPointerDown: (e: PointerEvent) => e.stopPropagation(),
    onBlur: commit,
  });
}

function SvgNode({ node, style }: { node: DesignNode; style: CSSProperties }) {
  const safe = sanitizeSvgMarkup(node.svg);
  if (!safe) return <div {...(baseProps(node, style) as object)} className="dz-img-missing" />;
  return <svg {...(baseProps(node, { display: "block", ...style }) as object)} {...svgRootProps(safe.attrs)} dangerouslySetInnerHTML={{ __html: safe.inner }} />;
}
