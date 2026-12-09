// Code-ish display: CopyButton, CodeBlock, UnifiedDiff (its files' tables are DiffTable).
import { useMemo, useState, type ReactNode } from "react";
import { parseUnifiedDiff, type DiffFile } from "./diff";
import { IconButton } from "./Button";
import { DiffTable } from "./DiffTable";
import { Icon } from "./icons";
import { Tooltip } from "./overlays";
import { cx } from "./util";

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for http (non-secure) origins, e.g. a LAN address.
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

export function CopyButton({ text, label = "Copy", size = "sm", className, showLabel }: { text: string; label?: string; size?: "sm" | "md"; className?: string; showLabel?: boolean }) {
  const [copied, setCopied] = useState(false);
  const onClick = async () => {
    if (await copyText(text)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };
  const btn = (
    <button type="button" className={cx(showLabel ? `btn btn--ghost btn--${size}` : `icon-btn icon-btn--ghost icon-btn--${size}`, "copy-btn", copied && "is-copied", className)} aria-label={copied ? "Copied" : label} onClick={onClick}>
      <Icon name={copied ? "check" : "copy"} size={size === "md" ? 16 : 14} />
      {showLabel && <span className="btn__label">{copied ? "Copied" : label}</span>}
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied" : ""}
      </span>
    </button>
  );
  return showLabel ? btn : <Tooltip label={copied ? "Copied" : label}>{btn}</Tooltip>;
}

export function CodeBlock({ code, language, title, copy = true, wrap = false, maxHeight, className }: { code: string; language?: string; title?: ReactNode; copy?: boolean; wrap?: boolean; maxHeight?: number | string; className?: string }) {
  return (
    <div className={cx("code-block", className)}>
      {(title || language || copy) && (
        <div className="code-block__header">
          <span className="code-block__title">{title ?? language}</span>
          {copy && <CopyButton text={code} label="Copy code" />}
        </div>
      )}
      <pre className={cx("code-block__pre", wrap && "is-wrapped")} style={{ maxHeight }} tabIndex={0}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

// ---------------------------------------------------------------- unified diff

// Parsing lives in diff.ts (pure, unit-tested); re-exported so existing imports keep working.
export { groupHunks, matchHunks, parseUnifiedDiff, rawLine, type DiffFile, type DiffHunkLines, type DiffLine } from "./diff";

export function DiffStat({ additions, deletions, className }: { additions: number; deletions: number; className?: string }) {
  const total = additions + deletions;
  const blocks = 5;
  const add = total ? Math.round((additions / total) * blocks) : 0;
  return (
    <span className={cx("diffstat", className)} aria-label={`${additions} additions, ${deletions} deletions`}>
      <span className="diffstat__add">+{additions}</span>
      <span className="diffstat__del">−{deletions}</span>
      <span className="diffstat__blocks" aria-hidden="true">
        {Array.from({ length: blocks }, (_, i) => (
          <span key={i} className={i < add ? "is-add" : i < (total ? blocks : 0) ? "is-del" : ""} />
        ))}
      </span>
    </span>
  );
}

export interface UnifiedDiffProps {
  diff: string;
  /** Files collapsed initially when there are more than this many (default 6). */
  collapseAfter?: number;
  /** Extra content per file header (e.g. flags from an ApplyPlan). */
  fileAside?: (file: DiffFile) => ReactNode;
  /** Every file gets an Open button and its numbered lines open it: the caller shows the file (the code viewer). Deleted and binary files have none. */
  onOpenFile?: (path: string, line?: number) => void;
  className?: string;
}

export function UnifiedDiff({ diff, collapseAfter = 6, fileAside, onOpenFile, className }: UnifiedDiffProps) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    if (files.length > collapseAfter) for (const f of files) init[f.path] = true;
    return init;
  });
  if (files.length === 0) return <div className={cx("diff diff--empty", className)}>No changes.</div>;
  const totalAdd = files.reduce((n, f) => n + f.additions, 0);
  const totalDel = files.reduce((n, f) => n + f.deletions, 0);
  const allCollapsed = files.every((f) => collapsed[f.path]);
  return (
    <div className={cx("diff", className)}>
      <div className="diff__summary">
        <span>
          {files.length} {files.length === 1 ? "file" : "files"} changed
        </span>
        <DiffStat additions={totalAdd} deletions={totalDel} />
        <button
          type="button"
          className="btn btn--ghost btn--sm diff__toggle-all"
          onClick={() => {
            const next: Record<string, boolean> = {};
            for (const f of files) next[f.path] = !allCollapsed;
            setCollapsed(next);
          }}
        >
          <span className="btn__label">{allCollapsed ? "Expand all" : "Collapse all"}</span>
        </button>
      </div>
      {files.map((f) => {
        const isCollapsed = !!collapsed[f.path];
        return (
          <section key={f.path} className="diff__file">
            <header className="diff__file-header">
              <button type="button" className="diff__file-toggle" aria-expanded={!isCollapsed} onClick={() => setCollapsed((c) => ({ ...c, [f.path]: !isCollapsed }))}>
                <Icon name={isCollapsed ? "chevron-right" : "chevron-down"} size={14} />
                <span className="diff__path">
                  {f.status === "renamed" && f.oldPath ? (
                    <>
                      <span className="diff__old-path">{f.oldPath}</span> → {f.path}
                    </>
                  ) : (
                    f.path
                  )}
                </span>
              </button>
              {f.status !== "modified" && <span className={cx("diff__status", `diff__status--${f.status}`)}>{f.status}</span>}
              {fileAside?.(f)}
              <DiffStat additions={f.additions} deletions={f.deletions} />
              {onOpenFile && f.status !== "deleted" && f.status !== "binary" && <IconButton icon="code" size="sm" label={`Open ${f.path}`} onClick={() => onOpenFile(f.path, f.lines.find((l) => l.newNo !== null && l.kind === "add")?.newNo ?? undefined)} />}
            </header>
            {!isCollapsed &&
              (f.status === "binary" ? (
                <div className="diff__binary">Binary file</div>
              ) : (
                <DiffTable file={f} label={`Changes in ${f.path}`} onLine={onOpenFile ? (line) => onOpenFile(f.path, line) : undefined} lineLabel={(n) => `Open ${f.path} at line ${n}`} />
              ))}
          </section>
        );
      })}
    </div>
  );
}
