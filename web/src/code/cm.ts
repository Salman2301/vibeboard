// The code viewer's editor: CodeMirror 6, set up once here. This is the only module that imports @codemirror/*,
// and CodeViewer loads it with import(), so the editor is a separate chunk that only an owner opening a file
// downloads. Line numbers, active line, history, bracket matching, search (⌘F), a highlighted target line,
// the language mode of the file, read-only through a compartment, and ⌘S / Ctrl+S to save. Colours come from
// tokens.css, so light and dark follow the app.
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { closeSearchPanel, highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorSelection, EditorState, StateEffect, StateField, type Extension, type Range, type Text } from "@codemirror/state";
import { Decoration, drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, WidgetType, type DecorationSet } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { findConflicts, resolveChange, type ConflictTake } from "./conflicts.ts";
import type { EditorLanguage } from "./lang.ts";

export interface EditorOptions {
  doc: string;
  language: EditorLanguage;
  readOnly: boolean;
  /** 1-based line to scroll to and mark; null: the top. */
  line: number | null;
  /** The document changed (typing, undo): ask `dirty()` whether it differs from what was loaded or saved. */
  onChange: () => void;
  /** ⌘S / Ctrl+S. */
  onSave: () => void;
}

export interface EditorHandle {
  /** The current text. */
  text(): string;
  /** The text differs from what was loaded or last marked saved. */
  dirty(): boolean;
  /** What is in the editor now is what is on disk. */
  markSaved(): void;
  /** Replace the whole document (a reload), keeping it clean. */
  load(doc: string, line?: number | null): void;
  setReadOnly(readOnly: boolean): void;
  goToLine(line: number): void;
  /** Conflict blocks left in the text (the markers git wrote). */
  conflicts(): number;
  /** Move to the next (1) or previous (-1) conflict block; false when there is none. */
  nextConflict(direction: 1 | -1): boolean;
  /** What git's ours and theirs are called here (the buttons' tooltips and the bar). */
  setSides(sides: { ours: string; theirs: string } | null): void;
  /** Close an open panel (search): true when one was open. The viewer's Esc closes that before the viewer. */
  closePanels(): boolean;
  focus(): void;
  destroy(): void;
}

/** The language mode, each in its own chunk: a .tsx file never downloads the HTML or Markdown parsers. */
async function languageExtension(language: EditorLanguage): Promise<Extension> {
  switch (language) {
    case "javascript":
    case "jsx":
    case "typescript":
    case "tsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ jsx: language === "jsx" || language === "tsx", typescript: language === "typescript" || language === "tsx" });
    }
    case "css":
      return (await import("@codemirror/lang-css")).css();
    case "json":
      return (await import("@codemirror/lang-json")).json();
    case "html":
      return (await import("@codemirror/lang-html")).html();
    case "markdown":
      return (await import("@codemirror/lang-markdown")).markdown();
    default:
      return [];
  }
}

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword], color: "var(--status-iteration-fg)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--status-done-fg)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--status-needs-fg)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--text-faint)", fontStyle: "italic" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--status-agent-fg)" },
  { tag: [t.tagName, t.angleBracket], color: "var(--status-error-fg)" },
  { tag: [t.attributeName, t.propertyName], color: "var(--accent-text)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--link)" },
  { tag: [t.heading], fontWeight: "600" },
  { tag: [t.link, t.url], color: "var(--link)", textDecoration: "underline" },
  { tag: t.invalid, color: "var(--status-error-fg)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "var(--surface)", fontSize: "var(--text-sm)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.55" },
  ".cm-content": { caretColor: "var(--text)", padding: "var(--space-2) 0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--text)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--selection)" },
  ".cm-gutters": { backgroundColor: "var(--surface-2)", color: "var(--text-faint)", borderRight: "1px solid var(--border)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--surface-3) 45%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--surface-3)", color: "var(--text-muted)" },
  ".cm-target-line": { backgroundColor: "var(--accent-subtle)" },
  ".cm-matchingBracket": { backgroundColor: "var(--surface-3)", outline: "1px solid var(--border-strong)" },
  ".cm-searchMatch": { backgroundColor: "var(--status-needs-bg)", outline: "1px solid var(--status-needs-border)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--status-needs-solid)" },
  ".cm-conflict-bar": { display: "flex", alignItems: "center", gap: "var(--space-2)", padding: "2px var(--space-3)", fontFamily: "var(--font-sans)", fontSize: "var(--text-xs)", color: "var(--text-muted)", backgroundColor: "var(--surface-3)", borderTop: "1px solid var(--border-strong)" },
  ".cm-conflict-bar__n": { fontWeight: "var(--weight-semibold)", color: "var(--text)" },
  ".cm-conflict-bar__sides": { flex: "1", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  ".cm-conflict-btn": { font: "inherit", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-xs)", background: "var(--surface)", color: "var(--text)", padding: "1px 8px", cursor: "pointer" },
  ".cm-conflict-btn:hover": { backgroundColor: "var(--surface-2)" },
  ".cm-conflict-btn:disabled": { opacity: "0.5", cursor: "default" },
  ".cm-conflict-open, .cm-conflict-mid, .cm-conflict-close, .cm-conflict-basemark": { backgroundColor: "var(--surface-3)", color: "var(--text-muted)" },
  ".cm-conflict-ours": { backgroundColor: "var(--status-done-bg)" },
  ".cm-conflict-theirs": { backgroundColor: "var(--status-agent-bg)" },
  ".cm-conflict-base": { backgroundColor: "var(--surface-2)", color: "var(--text-muted)" },
  ".cm-panels": { backgroundColor: "var(--surface-2)", color: "var(--text)", borderColor: "var(--border)" },
  ".cm-panel input, .cm-panel button": { font: "inherit", fontSize: "var(--text-xs)" },
});

/** The line marked as "here" (the element's or component's site). */
const setTarget = StateEffect.define<number | null>();
const target = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setTarget)) continue;
      if (e.value === null || e.value < 1 || e.value > tr.state.doc.lines) return Decoration.none;
      return Decoration.set([Decoration.line({ class: "cm-target-line" }).range(tr.state.doc.line(e.value).from)]);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** What git's ours and theirs are called in this file (from the status's conflictSides). */
const setSides = StateEffect.define<{ ours: string; theirs: string } | null>();
const sidesField = StateField.define<{ ours: string; theirs: string } | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setSides)) return e.value;
    return value;
  },
});

/** The bar above a conflict block: Keep ours, Keep theirs, Keep both. It reads the block again when clicked. */
class ConflictBar extends WidgetType {
  readonly index: number;
  readonly total: number;
  readonly sides: { ours: string; theirs: string } | null;
  constructor(index: number, total: number, sides: { ours: string; theirs: string } | null) {
    super();
    this.index = index;
    this.total = total;
    this.sides = sides;
  }
  eq(other: ConflictBar): boolean {
    return other.index === this.index && other.total === this.total && other.sides?.ours === this.sides?.ours && other.sides?.theirs === this.sides?.theirs;
  }
  toDOM(view: EditorView): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "cm-conflict-bar";
    const n = document.createElement("span");
    n.className = "cm-conflict-bar__n";
    n.textContent = `Conflict ${this.index + 1} of ${this.total}`;
    bar.append(n);
    const sides = document.createElement("span");
    sides.className = "cm-conflict-bar__sides";
    sides.textContent = this.sides ? `ours is ${this.sides.ours}, theirs is ${this.sides.theirs}` : "";
    bar.append(sides);
    const buttons: [ConflictTake, string, string][] = [
      ["ours", "Keep ours", this.sides ? `Keep the lines of ${this.sides.ours}` : "Keep the lines above the ======= line"],
      ["theirs", "Keep theirs", this.sides ? `Keep the lines of ${this.sides.theirs}` : "Keep the lines below the ======= line"],
      ["both", "Keep both", "Keep both, ours first"],
    ];
    for (const [take, text, title] of buttons) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "cm-conflict-btn";
      b.textContent = text;
      b.title = title;
      b.disabled = view.state.readOnly;
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => {
        if (view.state.readOnly) return;
        const block = findConflicts(view.state.doc.toString())[this.index];
        if (block) view.dispatch({ changes: resolveChange(block, take), userEvent: "input.conflict" });
        view.focus();
      });
      bar.append(b);
    }
    return bar;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

function conflictDecorations(state: EditorState): DecorationSet {
  const doc = state.doc;
  const blocks = findConflicts(doc.toString());
  if (!blocks.length) return Decoration.none;
  const sides = state.field(sidesField, false) ?? null;
  const ranges: Range<Decoration>[] = [];
  blocks.forEach((b, i) => {
    ranges.push(Decoration.widget({ widget: new ConflictBar(i, blocks.length, sides), block: true, side: -1 }).range(doc.line(b.openLine).from));
    const mark = (from: number, to: number, cls: string) => {
      for (let n = from; n <= to && n <= doc.lines; n++) ranges.push(Decoration.line({ class: cls }).range(doc.line(n).from));
    };
    mark(b.openLine, b.openLine, "cm-conflict-open");
    mark(b.openLine + 1, (b.baseLine ?? b.midLine) - 1, "cm-conflict-ours");
    if (b.baseLine) {
      mark(b.baseLine, b.baseLine, "cm-conflict-basemark");
      mark(b.baseLine + 1, b.midLine - 1, "cm-conflict-base");
    }
    mark(b.midLine, b.midLine, "cm-conflict-mid");
    mark(b.midLine + 1, b.closeLine - 1, "cm-conflict-theirs");
    mark(b.closeLine, b.closeLine, "cm-conflict-close");
  });
  return Decoration.set(ranges, true);
}

/** Conflict blocks drawn over the text: tinted sides, and a bar with the three Keep buttons above each. */
const conflictField = StateField.define<DecorationSet>({
  create: (state) => conflictDecorations(state),
  update(deco, tr) {
    if (tr.docChanged || tr.effects.some((e) => e.is(setSides))) return conflictDecorations(tr.state);
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Move the cursor to the next or previous conflict block (wrapping); false when the file has none. */
function jumpConflict(view: EditorView, direction: 1 | -1): boolean {
  const blocks = findConflicts(view.state.doc.toString());
  if (!blocks.length) return false;
  const at = view.state.selection.main.head;
  const starts = blocks.map((b) => b.start);
  const next = direction === 1 ? (starts.find((s) => s > at) ?? starts[0]!) : ([...starts].reverse().find((s) => s < at) ?? starts[starts.length - 1]!);
  view.dispatch({ selection: EditorSelection.cursor(next), effects: EditorView.scrollIntoView(next, { y: "start", yMargin: 48 }) });
  return true;
}

export function createEditor(parent: HTMLElement, opts: EditorOptions): EditorHandle {
  const readOnly = new Compartment();
  const language = new Compartment();
  let destroyed = false;
  // The mode arrives after the first paint (its chunk loads once); until then the text shows plain.
  let mode: Extension = [];
  void languageExtension(opts.language).then(
    (ext) => {
      mode = ext;
      if (!destroyed) view.dispatch({ effects: language.reconfigure(ext) });
    },
    () => undefined,
  );
  const editable = (ro: boolean) => [EditorState.readOnly.of(ro), EditorView.editable.of(!ro)];
  let saved: Text;
  let ro = opts.readOnly;
  const state = (doc: string) =>
    EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightSelectionMatches(),
        syntaxHighlighting(highlight),
        language.of(mode),
        target,
        sidesField,
        conflictField,
        readOnly.of(editable(ro)),
        keymap.of([
          { key: "Mod-s", preventDefault: true, run: () => (opts.onSave(), true) },
          // Before the default keymap, whose Alt-Up / Alt-Down move the line: they jump between conflicts only when there are some.
          { key: "Alt-ArrowDown", run: (v) => jumpConflict(v, 1) },
          { key: "Alt-ArrowUp", run: (v) => jumpConflict(v, -1) },
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) opts.onChange();
        }),
        theme,
      ],
    });
  const view = new EditorView({ state: state(opts.doc), parent });
  saved = view.state.doc;

  const goToLine = (line: number) => {
    const n = Math.min(Math.max(1, Math.floor(line)), view.state.doc.lines);
    const at = view.state.doc.line(n).from;
    view.dispatch({ selection: EditorSelection.cursor(at), effects: [setTarget.of(n), EditorView.scrollIntoView(at, { y: "center" })] });
  };
  if (opts.line) goToLine(opts.line);

  return {
    text: () => view.state.doc.toString(),
    dirty: () => !view.state.doc.eq(saved),
    markSaved: () => {
      saved = view.state.doc;
    },
    load(doc, line) {
      view.setState(state(doc));
      saved = view.state.doc;
      if (line) goToLine(line);
    },
    setReadOnly(value) {
      ro = value;
      view.dispatch({ effects: readOnly.reconfigure(editable(value)) });
    },
    goToLine,
    conflicts: () => findConflicts(view.state.doc.toString()).length,
    nextConflict: (direction) => jumpConflict(view, direction),
    setSides: (sides) => view.dispatch({ effects: setSides.of(sides) }),
    closePanels: () => closeSearchPanel(view),
    focus: () => view.focus(),
    destroy() {
      destroyed = true;
      view.destroy();
    },
  };
}
