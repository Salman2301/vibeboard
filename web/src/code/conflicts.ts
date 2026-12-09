// Conflict blocks in a file git left half merged: `<<<<<<<` ours, `=======` theirs, `>>>>>>>` (and diff3's `|||||||`
// base). Pure (no editor), so test/unit/web/conflict-markers.test.ts imports it; cm.ts draws the blocks and their
// Keep ours / Keep theirs / Keep both buttons from it.

export interface ConflictBlock {
  /** Offsets: the block starts at its `<<<<<<<` line and ends after its `>>>>>>>` line, newline included. */
  start: number;
  end: number;
  /** 1-based lines of the three marker lines (the base marker line is null without diff3). */
  openLine: number;
  midLine: number;
  closeLine: number;
  baseLine: number | null;
  /** What each side holds, lines with their newlines. */
  ours: string;
  theirs: string;
  base: string | null;
  /** Text after `<<<<<<< ` and `>>>>>>> ` (git's label for each side). */
  oursLabel: string;
  theirsLabel: string;
}

export type ConflictTake = "ours" | "theirs" | "both";

const OPEN = /^<{7}(?: (.*))?$/;
const BASE = /^\|{7}(?: (.*))?$/;
const MID = /^={7}$/;
const CLOSE = /^>{7}(?: (.*))?$/;

/** Every well-formed conflict block of the text, in order. A marker out of place (no close, a nested open) is plain text. */
export function findConflicts(text: string): ConflictBlock[] {
  const blocks: ConflictBlock[] = [];
  if (!text.includes("<<<<<<<")) return blocks;
  const lines: { text: string; from: number; to: number }[] = [];
  for (let at = 0; at <= text.length; ) {
    const nl = text.indexOf("\n", at);
    const to = nl === -1 ? text.length : nl + 1;
    if (at < text.length) lines.push({ text: text.slice(at, nl === -1 ? text.length : nl).replace(/\r$/, ""), from: at, to });
    if (nl === -1) break;
    at = to;
  }
  let i = 0;
  while (i < lines.length) {
    const open = OPEN.exec(lines[i]!.text);
    if (!open) {
      i++;
      continue;
    }
    let base = -1;
    let mid = -1;
    let close = -1;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const t = lines[j]!.text;
      if (OPEN.test(t)) break;
      if (mid === -1 && base === -1 && BASE.test(t)) base = j;
      else if (mid === -1 && MID.test(t)) mid = j;
      else if (mid !== -1 && CLOSE.test(t)) {
        close = j;
        break;
      }
    }
    if (close === -1) {
      // Not a block: the open marker is text, and what came after it may hold a real block.
      i++;
      continue;
    }
    const slice = (a: number, b: number): string => text.slice(lines[a]!.from, lines[b]!.from);
    const oursEnd = base !== -1 ? base : mid;
    blocks.push({
      start: lines[i]!.from,
      end: lines[close]!.to,
      openLine: i + 1,
      midLine: mid + 1,
      baseLine: base !== -1 ? base + 1 : null,
      closeLine: close + 1,
      ours: slice(i + 1, oursEnd),
      theirs: slice(mid + 1, close),
      base: base !== -1 ? slice(base + 1, mid) : null,
      oursLabel: open[1] ?? "",
      theirsLabel: CLOSE.exec(lines[close]!.text)?.[1] ?? "",
    });
    i = close + 1;
  }
  return blocks;
}

/** The text change that settles a block: it is replaced by ours, theirs, or ours then theirs. */
export function resolveChange(block: ConflictBlock, take: ConflictTake): { from: number; to: number; insert: string } {
  const insert = take === "ours" ? block.ours : take === "theirs" ? block.theirs : block.ours + block.theirs;
  return { from: block.start, to: block.end, insert };
}

/** The text with every block settled the same way. */
export function resolveAll(text: string, take: ConflictTake): string {
  const blocks = findConflicts(text);
  let out = "";
  let at = 0;
  for (const b of blocks) {
    out += text.slice(at, b.start) + resolveChange(b, take).insert;
    at = b.end;
  }
  return out + text.slice(at);
}
