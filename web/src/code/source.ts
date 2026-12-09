// Sites and texts for the code viewer: a map's "file:line:col" parsed into what to open, and a small line diff
// for "Compare" when a save finds the file changed on disk. Pure (no DOM, no React), so the unit tests run it
// under node.
import type { DiffLine } from "../ui/diff.ts";

export interface SourceSite {
  path: string;
  line: number | null;
  col: number | null;
}

/**
 * "web/src/app/page.tsx:12:5" → { path, line, col }; "src/x.tsx:12" and "src/x.tsx" too. Absolute paths, `..`,
 * URLs and empty input give null: the viewer opens repo-relative paths only (the server checks them again).
 */
export function parseSource(source: string | null | undefined): SourceSite | null {
  const raw = (source ?? "").trim();
  if (!raw || /[\0\r\n]/.test(raw)) return null;
  const m = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(raw);
  if (!m) return null;
  const path = m[1].replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path || path.startsWith("/") || /^[A-Za-z]:\//.test(path) || /^[a-z][\w+.-]*:\/\//i.test(path)) return null;
  if (path.split("/").some((p) => p === "..")) return null;
  const line = m[2] ? Number(m[2]) : null;
  const col = m[3] ? Number(m[3]) : null;
  return { path, line: line && line > 0 ? line : null, col: col && col > 0 ? col : null };
}

/** Folder segments of a path for the viewer's breadcrumb: ["web", "src", "app", "page.tsx"]. */
export function pathSegments(path: string): string[] {
  return path.split("/").filter(Boolean);
}

/** Past this many line pairs the compare is not computed (it would freeze the tab). */
export const MAX_DIFF_CELLS = 4_000_000;

/**
 * A unified line diff of `before` → `after` (longest common subsequence), as DiffTable lines; null when the
 * files are too large to compare here.
 */
export function lineDiff(before: string, after: string): DiffLine[] | null {
  const a = before.split("\n");
  const b = after.split("\n");
  // Common head and tail are context: only the middle is compared.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  if (am.length * bm.length > MAX_DIFF_CELLS) return null;
  const n = am.length;
  const m = bm.length;
  // lcs[i][j]: the LCS length of am[i..] and bm[j..], in one flat array.
  const lcs = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * (m + 1) + j] = am[i] === bm[j] ? lcs[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(lcs[(i + 1) * (m + 1) + j], lcs[i * (m + 1) + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let oldNo = 1;
  let newNo = 1;
  const ctx = (text: string) => out.push({ kind: "ctx", text, oldNo: oldNo++, newNo: newNo++ });
  for (let k = 0; k < head; k++) ctx(a[k]);
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && am[i] === bm[j]) {
      ctx(am[i]);
      i++;
      j++;
    } else if (i < n && (j === m || lcs[(i + 1) * (m + 1) + j] >= lcs[i * (m + 1) + j + 1])) {
      out.push({ kind: "del", text: am[i++], oldNo: oldNo++, newNo: null });
    } else {
      out.push({ kind: "add", text: bm[j++], oldNo: null, newNo: newNo++ });
    }
  }
  for (let k = a.length - tail; k < a.length; k++) ctx(a[k]);
  return out;
}

/** Only the changed lines with `context` lines around them; runs of unchanged lines become one hunk marker. */
export function foldContext(lines: DiffLine[], context = 3): DiffLine[] {
  const keep = new Uint8Array(lines.length);
  lines.forEach((l, k) => {
    if (l.kind === "ctx") return;
    for (let d = Math.max(0, k - context); d <= Math.min(lines.length - 1, k + context); d++) keep[d] = 1;
  });
  const out: DiffLine[] = [];
  let skipped = 0;
  lines.forEach((l, k) => {
    if (keep[k]) {
      if (skipped) out.push({ kind: "hunk", text: `… ${skipped} unchanged line${skipped === 1 ? "" : "s"}`, oldNo: null, newNo: null });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped && out.length) out.push({ kind: "hunk", text: `… ${skipped} unchanged line${skipped === 1 ? "" : "s"}`, oldNo: null, newNo: null });
  return out;
}
