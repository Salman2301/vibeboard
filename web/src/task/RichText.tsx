// Markdown-ish rendering for thread messages: ``` fences, headings, lists (richBlocks.ts), `code`, **bold**, file paths,
// @mentions (@screen, @screen v2, @screen@mobile v2, @task#3), #n references and links. No HTML is ever injected.
import { Fragment, type ReactNode } from "react";
import { CodeBlock } from "../ui";
import { richBlocks } from "./richBlocks";

const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(https?:\/\/[^\s)]+)|(@task#\d+|@[a-z0-9][a-z0-9-]*(?:@[a-z][a-z0-9-]*)?(?:\s+v\d+)?)|((?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,6}(?::\d+)?)|(#\d+\b)/gi;

/** An `@` inside a word (an email, pnpm@8) or a scoped package (@playwright/test) is not a mention. */
export function notMention(text: string, at: number, match: string): boolean {
  return (at > 0 && /[\w./-]/.test(text[at - 1])) || text[at + match.length] === "/";
}

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const k = `${keyBase}-${i++}`;
    const [all, code, bold, url, mention, path, ref] = m;
    if (code) out.push(<code key={k} className="rt__code">{code.slice(1, -1)}</code>);
    else if (bold) out.push(<strong key={k}>{bold.slice(2, -2)}</strong>);
    else if (url)
      out.push(
        <a key={k} href={url} target="_blank" rel="noreferrer noopener" className="rt__link">
          {url.replace(/^https?:\/\//, "")}
        </a>,
      );
    else if (mention && !notMention(text, at, all)) out.push(<span key={k} className="rt__mention">{mention}</span>);
    else if (path) out.push(<span key={k} className="rt__path" title={path}>{path}</span>);
    else if (ref) out.push(<span key={k} className="rt__ref">{ref}</span>);
    else out.push(all);
    last = at + all.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Render agent / user text with light formatting. */
export function RichText({ text, className }: { text: string; className?: string }) {
  const blocks: ReactNode[] = [];
  const parts = text.split(/```/);
  parts.forEach((part, idx) => {
    if (idx % 2 === 1) {
      const nl = part.indexOf("\n");
      const lang = nl > 0 ? part.slice(0, nl).trim() : "";
      const code = (nl >= 0 ? part.slice(nl + 1) : part).replace(/\n$/, "");
      blocks.push(<CodeBlock key={`c${idx}`} code={code} language={lang || undefined} maxHeight={280} className="rt__block" />);
      return;
    }
    richBlocks(part).forEach((b, j) => {
      const key = `${idx}-${j}`;
      if (b.kind === "h") {
        blocks.push(
          <p key={`h${key}`} className="rt__h">
            {inline(b.text, `h${key}`)}
          </p>,
        );
      } else if (b.kind === "table") {
        blocks.push(
          <div key={`t${key}`} className="rt__table-wrap">
            <table className="rt__table">
              <thead>
                <tr>{b.head.map((c, k) => <th key={k}>{inline(c, `th${key}-${k}`)}</th>)}</tr>
              </thead>
              <tbody>
                {b.rows.map((r, n) => (
                  <tr key={n}>{r.map((c, k) => <td key={k}>{inline(c, `td${key}-${n}-${k}`)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
      } else if (b.kind === "list") {
        const items = b.items.map((it, k) => <li key={k}>{inline(it, `l${key}-${k}`)}</li>);
        blocks.push(
          b.ordered ? (
            <ol key={`l${key}`} className="rt__list" start={b.start === 1 ? undefined : b.start}>
              {items}
            </ol>
          ) : (
            <ul key={`l${key}`} className="rt__list">
              {items}
            </ul>
          ),
        );
      } else {
        blocks.push(
          <p key={`p${key}`} className="rt__p">
            {b.lines.map((l, k) => (
              <Fragment key={k}>
                {k > 0 && <br />}
                {inline(l, `p${key}-${k}`)}
              </Fragment>
            ))}
          </p>,
        );
      }
    });
  });
  return <div className={className ? `rt ${className}` : "rt"}>{blocks}</div>;
}

/** Plain one-line text for previews (strips markdown marks). */
export function plainText(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/[`*]/g, "").replace(/\s+/g, " ").trim();
}
