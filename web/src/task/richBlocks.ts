// The block structure of a thread message's text, between ``` fences (RichText.tsx renders it): paragraphs, bullet
// and numbered lists, headings and pipe tables (`| a | b |`, the `|---|` line dropped). A paragraph may mix them: "Learned:" then "- a" "- b" is a paragraph line, then a
// list. A line indented under a list item continues that item. Pure, so it is unit tested without a DOM.

export type RichBlock =
  | { kind: "p"; lines: string[] }
  | { kind: "list"; ordered: boolean; start: number; items: string[] }
  | { kind: "h"; text: string }
  | { kind: "table"; head: string[]; rows: string[][] };

const LIST = /^\s*([-*•]|(\d+)[.)])\s+/;
const HEADING = /^\s*#{1,4}\s+/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;

const cells = (line: string): string[] => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const isRule = (row: string[]): boolean => row.length > 0 && row.every((c) => /^:?-{2,}:?$/.test(c));

/** The blocks of a run of text with no ``` fence in it. */
export function richBlocks(text: string): RichBlock[] {
  const blocks: RichBlock[] = [];
  for (const para of text.split(/\n{2,}/)) {
    if (!para.trim()) continue;
    let open: RichBlock | null = null;
    for (const line of para.split("\n")) {
      const item = LIST.exec(line);
      if (TABLE_ROW.test(line)) {
        const row = cells(line);
        if (open?.kind === "table") {
          if (!isRule(row)) open.rows.push(row);
        } else blocks.push((open = { kind: "table", head: row, rows: [] }));
      } else if (item) {
        const ordered = item[2] !== undefined;
        const body = line.slice(item[0].length);
        if (open?.kind === "list" && open.ordered === ordered) open.items.push(body);
        else blocks.push((open = { kind: "list", ordered, start: ordered ? Number(item[2]) : 1, items: [body] }));
      } else if (HEADING.test(line)) {
        blocks.push({ kind: "h", text: line.replace(HEADING, "") });
        open = null;
      } else if (open?.kind === "list" && /^\s+\S/.test(line)) {
        open.items[open.items.length - 1] += ` ${line.trim()}`;
      } else if (!line.trim()) {
        continue;
      } else if (open?.kind === "p") {
        open.lines.push(line);
      } else {
        blocks.push((open = { kind: "p", lines: [line] }));
      }
    }
  }
  return blocks;
}
