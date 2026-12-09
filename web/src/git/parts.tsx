// Pieces every section of the Git panel shares: a collapsible section (open or closed per section, remembered on
// this device), a path on one line, the chips of the screens a change makes stale (a click flies the board there),
// and the block that shows git's output after an action (a failing hook, a refused push).
import { useContext, useState, type ReactNode } from "react";
import { BoardContext } from "../board/context";
import { readLocal, writeLocal } from "../board/model";
import { openCode } from "../code/store";
import { CopyButton, Icon, IconButton, cx } from "../ui";
import { basename, dirname, ltr } from "../work/data";
import type { GitOutput } from "./state";

const SECTIONS_KEY = "vibeboard:git-sections";

/** A section of the Git tab: its head toggles it; the body renders only while open (closed sections load nothing). */
export function Section({
  id,
  title,
  count,
  sub,
  aside,
  defaultOpen = true,
  children,
}: {
  id: string;
  title: string;
  count?: number | null;
  sub?: ReactNode;
  /** Buttons on the right of the head, shown while open. */
  aside?: ReactNode;
  defaultOpen?: boolean;
  children: () => ReactNode;
}) {
  const [open, setOpenState] = useState<boolean>(() => readLocal<Record<string, boolean>>(SECTIONS_KEY, {})[id] ?? defaultOpen);
  const setOpen = (v: boolean) => {
    setOpenState(v);
    writeLocal(SECTIONS_KEY, { ...readLocal<Record<string, boolean>>(SECTIONS_KEY, {}), [id]: v });
  };
  const bodyId = `gtree-sec-${id}`;
  return (
    <section className="c-group gtree-sec" aria-label={title}>
      <h3 className="c-group__head c-group__head--plain gtree-sec__head">
        <button type="button" className="gtree-sec__toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={() => setOpen(!open)}>
          <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
          <span className="c-group__title">{title}</span>
          {count ? <span className="gtree-sec__n">{count}</span> : null}
        </button>
        {sub && <span className="gtree-sec__sub">{sub}</span>}
        {open && aside && <span className="gtree-sec__aside">{aside}</span>}
      </h3>
      {open && (
        <div id={bodyId} className="gtree-sec__body">
          {children()}
        </div>
      )}
    </section>
  );
}

/** A path on one line: the folder muted and cut from the left, the file name whole. */
export function FilePath({ path, from, onOpen }: { path: string; from?: string | null; onOpen?: () => void }) {
  const inner = (
    <>
      {dirname(path) && <span className="gtree-path__dir">{ltr(dirname(path))}</span>}
      <span className="gtree-path__name">{basename(path)}</span>
    </>
  );
  // With onOpen the path is a button: it opens the file in the code viewer.
  if (onOpen)
    return (
      <button type="button" className="gtree-path gtree-path--open" title={`Open ${path} in the code viewer`} onClick={onOpen}>
        {inner}
      </button>
    );
  return (
    <span className="gtree-path" title={from ? `${from} → ${path}` : path}>
      {inner}
    </span>
  );
}

/** A path with a folder, a dot extension and an optional :line, as git prints it (src/app.ts, web/src/a.tsx:12). */
const OUTPUT_PATH = /(?<![\w./@:-])((?:[\w@.-]+\/)+[\w@-][\w@.-]*\.[A-Za-z][\w]{0,9})(?::(\d+))?(?![\w/])/g;

/** git's output with the paths in it as buttons that open the file in the code viewer (`known`: the checkout's files, which count even without a folder). */
export function linkPaths(text: string, known: readonly string[] = []): ReactNode[] {
  const set = new Set(known);
  const parts: ReactNode[] = [];
  const lines = text.split("\n");
  lines.forEach((line, li) => {
    const bare = line.trim();
    // A whole line that is one known file (git lists them under a tab).
    if (set.has(bare)) {
      const lead = line.slice(0, line.indexOf(bare));
      parts.push(lead, <PathLink key={`k${li}`} path={bare} />, li < lines.length - 1 ? "\n" : "");
      return;
    }
    let last = 0;
    for (const m of line.matchAll(OUTPUT_PATH)) {
      const index = m.index ?? 0;
      parts.push(line.slice(last, index), <PathLink key={`p${li}-${index}`} path={m[1]!} line={m[2] ? Number(m[2]) : undefined} />);
      last = index + m[0].length;
    }
    parts.push(line.slice(last) + (li < lines.length - 1 ? "\n" : ""));
  });
  return parts;
}

function PathLink({ path, line }: { path: string; line?: number }) {
  return (
    <button type="button" className="gtree-out__path" title={`Open ${path} in the code viewer`} onClick={() => openCode({ path, line })}>
      {path}
      {line ? `:${line}` : ""}
    </button>
  );
}

/** A screen id's title on this board (the id when the board does not have it). */
export function useScreenTitle(): (id: string) => string | null {
  const ctx = useContext(BoardContext);
  return (id) => ctx?.screens.get(id)?.title ?? null;
}

/** The screens a change makes stale, as chips; a click flies the board to the screen. */
export function ScreenChips({ ids, label = "Makes stale", max = 8 }: { ids: readonly string[]; label?: string; max?: number }) {
  const ctx = useContext(BoardContext);
  const [all, setAll] = useState(false);
  if (!ids.length) return null;
  const shown = all ? ids : ids.slice(0, max);
  return (
    <div className="gtree-screens" role="group" aria-label={`${label}: ${ids.length} screens`}>
      <span className="gtree-screens__label">{label}</span>
      {shown.map((id) => {
        const screen = ctx?.screens.get(id);
        return screen ? (
          <button key={id} type="button" className="gtree-screen" title={`Show ${screen.title} on the board`} onClick={() => ctx?.flyToScreen(id, { pulse: true })}>
            {screen.title}
          </button>
        ) : (
          <span key={id} className="gtree-screen is-off" title="Not on this board">
            {id}
          </span>
        );
      })}
      {ids.length > shown.length && (
        <button type="button" className="gtree-screen gtree-screen--more" onClick={() => setAll(true)}>
          +{ids.length - shown.length} more
        </button>
      )}
    </div>
  );
}

/** git's output after an action: a failing hook's stdout and stderr, a refused switch, where a push went. */
export function OutputBlock({ output, onClose, className, files }: { output: GitOutput; onClose: () => void; className?: string; files?: readonly string[] }) {
  const [open, setOpen] = useState(true);
  return (
    <div className={cx("gtree-out", output.ok ? "is-ok" : "is-error", className)} role={output.ok ? "status" : "alert"}>
      <div className="gtree-out__head">
        <Icon name={output.ok ? "check-circle" : "warning"} size={13} />
        <button type="button" className="gtree-out__title" aria-expanded={open} onClick={() => setOpen(!open)}>
          {output.ok ? "git's output" : output.title}
          <Icon name={open ? "chevron-up" : "chevron-down"} size={12} />
        </button>
        <CopyButton text={output.text} label="Copy git's output" />
        <IconButton icon="x" label="Dismiss the output" size="sm" onClick={onClose} />
      </div>
      {open && (
        <pre className="gtree-out__text" tabIndex={0}>
          {linkPaths(output.text, files)}
        </pre>
      )}
    </div>
  );
}
