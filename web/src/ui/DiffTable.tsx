// One file's diff as a table: the markup (.diff__table, .diff__hunk, .diff__line, ui.css) every diff view shares —
// UnifiedDiff (code.tsx), the work page's FileDiffView, a commit's CommitDiff and the Git panel's hunk view. Line
// numbers in one or two columns; a number of the file as it is now may be a button (onLine: open the file at that
// line); a hunk's header row may carry actions (hunkActions, by the hunk's index in the file).
import type { ReactNode } from "react";
import type { DiffFile, DiffLine } from "./diff";
import { cx } from "./util";

export interface DiffTableProps {
  file: Pick<DiffFile, "lines">;
  /** Accessible name of the table ("Changes in src/app.ts"). */
  label: string;
  /** both: old and new numbers · one: the new number, else the old one (narrow panels). Default both. */
  numbers?: "both" | "one";
  /** A click on a line number of the file as it is now (its new number). */
  onLine?: (line: number) => void;
  /** The button's accessible name for a line (default "Open at line N"). */
  lineLabel?: (line: number) => string;
  /** Buttons on the header row of the hunk at this index (0 = the file's first hunk). */
  hunkActions?: (index: number) => ReactNode;
  className?: string;
}

export function DiffTable({ file, label, numbers = "both", onLine, lineLabel = (n) => `Open at line ${n}`, hunkActions, className }: DiffTableProps) {
  let hunk = -1;
  const number = (n: number | null, clickable: boolean) => (
    <span className="diff__no" role="cell">
      {n !== null && clickable && onLine ? (
        <button type="button" className="diff__ln" title={lineLabel(n)} aria-label={lineLabel(n)} onClick={() => onLine(n)}>
          {n}
        </button>
      ) : (
        (n ?? "")
      )}
    </span>
  );
  return (
    <div className={cx("diff__table", className)} role="table" aria-label={label}>
      {file.lines.map((l: DiffLine, i) => {
        if (l.kind === "hunk") {
          hunk++;
          const actions = hunkActions?.(hunk);
          return (
            <div key={i} className={cx("diff__hunk", actions ? "diff__hunk--acts" : undefined)} role="row">
              <span role="cell" className="diff__hunk-text">
                {l.text}
              </span>
              {actions && (
                <span role="cell" className="diff__hunk-acts">
                  {actions}
                </span>
              )}
            </div>
          );
        }
        return (
          <div key={i} className={cx("diff__line", `diff__line--${l.kind}`)} role="row">
            {numbers === "both" ? (
              <>
                {number(l.oldNo, false)}
                {number(l.newNo, true)}
              </>
            ) : (
              number(l.newNo ?? l.oldNo, l.newNo !== null)
            )}
            <span className="diff__sign" aria-hidden="true">
              {l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}
            </span>
            <span className="diff__code" role="cell">
              {l.text || " "}
            </span>
          </div>
        );
      })}
    </div>
  );
}
