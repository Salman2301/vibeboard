// Unified diffs for the web: `git diff` text parsed into files and numbered lines, and a file's lines grouped into
// hunks. Pure (no React), so test/unit/web/diff.test.ts imports it; code.tsx re-exports parseUnifiedDiff and its types.
// Hunk bodies are read by their header's counts, so a removed "-- x" or an added "++ x" line inside a hunk stays a
// line (it is not taken for a "---" / "+++" file header). The Git panel's hunk actions name a hunk by the daemon's id
// (WorkingDiff.hunks, named by their exact bytes): matchHunks pairs those with the parsed hunks by header and body,
// and never rebuilds an id or a patch here.
import type { DiffHunk } from "../../../src/shared/types.ts";

export interface DiffLine {
  kind: "add" | "del" | "ctx" | "hunk" | "meta";
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "added" | "deleted" | "modified" | "renamed" | "binary";
  additions: number;
  deletions: number;
  lines: DiffLine[];
}

/** "@@ -12,7 +12,9 @@ name", or a combined diff's "@@@ -1,2 -1,2 +1,3 @@@" (one more @ per parent). */
const HUNK_HEADER = /^(@@+) ((?:-\d+(?:,\d+)? )+)\+(\d+)(?:,(\d+))? \1(?: |$)/;

/** Parse `git diff` output (unified format, combined diffs of a conflict too) into files and lines. */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let f: DiffFile | null = null;
  let oldNo = 0;
  let newNo = 0;
  // What is left of the current hunk's body (two-way diffs); a combined hunk's body is every prefixed line.
  let oldLeft = 0;
  let newLeft = 0;
  let combined = 0;
  const strip = (p: string) => p.replace(/^[ab]\//, "");
  const start = (path: string, oldPath: string | null): DiffFile => {
    const file: DiffFile = { path, oldPath, status: "modified", additions: 0, deletions: 0, lines: [] };
    files.push(file);
    oldLeft = newLeft = combined = 0;
    return file;
  };
  const raws = diff.split("\n");
  if (raws.at(-1) === "") raws.pop();
  for (const raw of raws) {
    // Inside a two-way hunk's body.
    if (f && (oldLeft > 0 || newLeft > 0)) {
      const sign = raw[0];
      if (sign === "+" && newLeft > 0) {
        f.additions++;
        f.lines.push({ kind: "add", text: raw.slice(1), oldNo: null, newNo: newNo++ });
        newLeft--;
        continue;
      }
      if (sign === "-" && oldLeft > 0) {
        f.deletions++;
        f.lines.push({ kind: "del", text: raw.slice(1), oldNo: oldNo++, newNo: null });
        oldLeft--;
        continue;
      }
      // A blank context line is " " (an empty line when the repo sets diff.suppressBlankEmpty).
      if ((sign === " " || raw === "") && oldLeft > 0 && newLeft > 0) {
        f.lines.push({ kind: "ctx", text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
        oldLeft--;
        newLeft--;
        continue;
      }
      if (sign === "\\") {
        f.lines.push({ kind: "meta", text: raw, oldNo: null, newNo: null });
        continue;
      }
      // Not a body line: the hunk was shorter than its header said (a cut diff); read the line as a header.
      oldLeft = newLeft = 0;
    }
    // Inside a combined hunk's body: one sign column per parent.
    if (f && combined > 0 && raw.length >= combined && /^[ +-]+$/.test(raw.slice(0, combined)) && !raw.startsWith("diff --")) {
      const cols = raw.slice(0, combined);
      const text = raw.slice(combined);
      if (cols.includes("-")) {
        f.deletions++;
        f.lines.push({ kind: "del", text, oldNo: null, newNo: null });
      } else if (cols.includes("+")) {
        f.additions++;
        f.lines.push({ kind: "add", text, oldNo: null, newNo: newNo++ });
      } else f.lines.push({ kind: "ctx", text, oldNo: null, newNo: newNo++ });
      continue;
    }
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
      f = start(m ? m[2] : raw.slice(11), m ? m[1] : null);
      continue;
    }
    if (raw.startsWith("diff --cc ") || raw.startsWith("diff --combined ")) {
      f = start(raw.slice(raw.indexOf(" ", 7) + 1), null);
      continue;
    }
    if (!f) {
      if (raw.startsWith("--- ") || raw.startsWith("+++ ") || raw.startsWith("@@")) f = start("", null);
      else continue;
    }
    const hunk = HUNK_HEADER.exec(raw);
    if (hunk) {
      const old = /^-(\d+)(?:,(\d+))?/.exec(hunk[2]) as RegExpExecArray;
      oldNo = Number(old[1]);
      newNo = Number(hunk[3]);
      if (hunk[1].length === 2) {
        oldLeft = old[2] === undefined ? 1 : Number(old[2]);
        newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
        combined = 0;
      } else {
        oldLeft = newLeft = 0;
        combined = hunk[1].length - 1;
      }
      f.lines.push({ kind: "hunk", text: raw, oldNo: null, newNo: null });
    } else if (raw.startsWith("@@")) {
      // A header this parser does not read: shown, with its body as context.
      f.lines.push({ kind: "hunk", text: raw, oldNo: null, newNo: null });
    } else if (raw.startsWith("new file mode")) f.status = "added";
    else if (raw.startsWith("deleted file mode")) f.status = "deleted";
    else if (raw.startsWith("rename from ")) {
      f.status = "renamed";
      f.oldPath = raw.slice(12);
    } else if (raw.startsWith("rename to ")) f.path = raw.slice(10);
    else if (raw.startsWith("Binary files")) f.status = "binary";
    else if (raw.startsWith("--- ")) {
      const p = raw.slice(4);
      // A new file has no old path.
      f.oldPath = p === "/dev/null" ? null : strip(p);
    } else if (raw.startsWith("+++ ")) {
      const p = raw.slice(4);
      if (p !== "/dev/null") f.path = strip(p);
      else if (f.oldPath) f.path = f.oldPath;
    } else if (raw.startsWith("\\")) f.lines.push({ kind: "meta", text: raw, oldNo: null, newNo: null });
    else if (raw.startsWith("+")) {
      f.additions++;
      f.lines.push({ kind: "add", text: raw.slice(1), oldNo: null, newNo: newNo++ });
    } else if (raw.startsWith("-")) {
      f.deletions++;
      f.lines.push({ kind: "del", text: raw.slice(1), oldNo: oldNo++, newNo: null });
    } else if (raw.startsWith(" ")) f.lines.push({ kind: "ctx", text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
  }
  return files.filter((x) => x.path || x.lines.length);
}

// ---------------------------------------------------------------- hunks

/** One hunk of a parsed file: its "@@" line and its body, with the daemon's id once matched. */
export interface DiffHunkLines {
  /** The "@@ … @@" line (kind "hunk"). */
  header: DiffLine;
  /** Context, added and removed lines, and "\ No newline at end of file". */
  lines: DiffLine[];
  additions: number;
  deletions: number;
  /** The daemon's id for this hunk (matchHunks); null when it has none: a cut hunk, a diff that cannot be split. */
  id: string | null;
}

/** A file's lines grouped by hunk, in order (lines before the first "@@" have none and are left out). */
export function groupHunks(file: Pick<DiffFile, "lines">): DiffHunkLines[] {
  const hunks: DiffHunkLines[] = [];
  let current: DiffHunkLines | null = null;
  for (const line of file.lines) {
    if (line.kind === "hunk") {
      current = { header: line, lines: [], additions: 0, deletions: 0, id: null };
      hunks.push(current);
    } else if (current) {
      current.lines.push(line);
      if (line.kind === "add") current.additions++;
      else if (line.kind === "del") current.deletions++;
    }
  }
  return hunks;
}

/** A body line as git wrote it: its sign, then its text ("\ No newline at end of file" as it is). */
export function rawLine(line: DiffLine): string {
  if (line.kind === "add") return `+${line.text}`;
  if (line.kind === "del") return `-${line.text}`;
  if (line.kind === "ctx") return ` ${line.text}`;
  return line.text;
}

/**
 * The parsed hunks with the daemon's ids: a parsed hunk takes the id of the next daemon hunk (in order) whose header
 * line and body lines are exactly its own. One that matches none (the daemon drops a cut last hunk; a combined diff's
 * lines have more than one sign) keeps id null, so it offers no action.
 */
export function matchHunks(hunks: readonly DiffHunkLines[], server: readonly Pick<DiffHunk, "id" | "header" | "lines">[]): DiffHunkLines[] {
  let next = 0;
  return hunks.map((h) => {
    for (let k = next; k < server.length; k++) {
      const s = server[k];
      if (s.header !== h.header.text || s.lines.length !== h.lines.length || !s.lines.every((l, i) => l === rawLine(h.lines[i]))) continue;
      next = k + 1;
      return { ...h, id: s.id };
    }
    return { ...h, id: null };
  });
}
