// HTML ↔ design nodes (src/shared/design-html.ts): real LLM-style screens parse into the node model (flex boxes, text
// with spans, icons, svg, inputs, links, entities), hostile parts are dropped, and an export parses back to the same
// tree (ids and styles kept).
import assert from "node:assert/strict";
import { test } from "node:test";
import { countNodes, walkNodes, type DesignFrame, type DesignNode } from "../../../src/shared/design.ts";
import { DESIGN_RESET_CSS, designResetCss, frameToHtml, googleFontsHref, nodeToHtml, parseDesignHtml, parseFrameHtml } from "../../../src/shared/design-html.ts";
import { DesignValidationError } from "../../../src/shared/design-validate.ts";

const SCREEN = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>.card{color:red}</style><script>alert(1)</script></head>
<body>
<div data-name="Today" style="width:402px;height:874px;background:#F7F7F8;display:flex;flex-direction:column;font-family:'Plus Jakarta Sans', sans-serif;margin:0 auto">
  <header style="padding:62px 20px 12px;display:flex;align-items:center;justify-content:space-between">
    <div style="display:flex;flex-direction:column;gap:2px">
      <span style="font-size:13px;color:#8E8E93">Tuesday, 14 May</span>
      <h1 style="font-size:28px;font-weight:700;color:#111">Good morning, Sam</h1>
    </div>
    <button data-link-to="New habit" data-action="Open the new habit form" style="width:36px;height:36px;border-radius:18px;background:#111;color:#fff;display:flex;align-items:center;justify-content:center">
      <svg data-icon="plus" width="20" height="20" stroke-width="2.5"></svg>
    </button>
  </header>
  <p style="padding:0 20px;color:#666;font-size:15px">You&rsquo;ve done <strong>3 of 5</strong> habits &mdash; keep&nbsp;going!<br>
     Streak: <em>12 days</em></p>
  <ul data-role="list" data-data="habits[] from the database: name, color, done" style="display:flex;flex-direction:column;gap:8px;padding:16px 20px">
    <li style="display:flex;align-items:center;gap:12px;background:#fff;border-radius:14px;padding:14px" data-link-to="frm_habitdetail1">
      <span style="width:10px;height:10px;border-radius:5px;background:#34C759"></span>
      <span style="flex:1;font-size:16px;font-weight:500">Drink water</span>
      <i data-icon="check-circle" style="color:#34C759"></i>
    <li style="padding:14px;background:#fff;border-radius:14px">Read 20 pages
  </ul>
  <img src="https://images.unsplash.com/photo-1?w=800" alt="Morning run" width="402" height="160" style="object-fit:cover">
  <img src="javascript:alert(1)" onerror="alert(2)">
  <input type=email placeholder="Email address" style="margin:0 20px;height:44px;border:1px solid #ddd;border-radius:10px;padding:0 12px">
  <svg viewBox="0 0 100 40" width="100" height="40" onload="alert(1)"><path d="M0 30 L50 10 L100 20" stroke="#5B5BD6" fill="none"/></svg>
  <nav class="tabbar" style="margin-top:auto;display:flex;justify-content:space-around;padding:8px 0 34px;background:#fff;border-top:1px solid #eee">
    <a href="#" style="display:flex;flex-direction:column;align-items:center;gap:2px;font-size:11px;color:#5B5BD6"><svg data-icon="home" width="24" height="24"></svg>Today</a>
    <a href="#" data-link-to="back" onclick="evil()" style="font-size:11px;color:#999">Back</a>
  </nav>
  <iframe src="https://evil.example"></iframe>
</div>
</body></html>`;

const frameOf = (style: DesignNode["style"], children: DesignNode[]): DesignFrame => ({
  id: "frm_today000001",
  name: "Today",
  kind: "screen",
  x: 0,
  y: 0,
  width: 402,
  height: 874,
  device: "iphone-16-pro",
  platform: "ios",
  screenId: "today",
  appId: null,
  route: "/today",
  start: true,
  notes: "The home screen.",
  root: { id: "frm_today000001", type: "box", name: "Frame", tag: "div", style: { ...style, width: "402px", height: "874px" }, children },
  build: null,
  updatedBy: { kind: "owner", taskId: null },
  version: 1,
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
});

const byName = (nodes: DesignNode[], name: string): DesignNode => {
  for (const root of nodes) for (const { node } of walkNodes(root)) if (node.name === name) return node;
  throw new Error(`no node named ${name}`);
};

test("a full LLM-written mobile screen parses into the node model", () => {
  const parsed = parseFrameHtml(SCREEN, { resolveLink: (ref) => (ref === "New habit" ? "frm_newhabit0001" : null) });
  assert.deepEqual(parsed.meta, { name: "Today", width: 402, height: 874 });
  assert.equal(parsed.style.display, "flex");
  assert.equal(parsed.style.fontFamily, "'Plus Jakarta Sans', sans-serif");
  const kids = parsed.children;
  assert.deepEqual(
    kids.map((k) => `${k.type}:${k.tag}`),
    ["box:header", "text:p", "box:ul", "image:img", "image:img", "input:input", "svg:svg", "box:nav"],
  );

  const button = byName(kids, "Button");
  assert.deepEqual(button.link, { to: "frm_newhabit0001", transition: "push" });
  assert.deepEqual(button.spec, { action: "Open the new habit form" });
  assert.deepEqual(button.children?.map((c) => [c.type, c.icon, c.style]), [["icon", "plus", { width: "20px", height: "20px", strokeWidth: "2.5" }]]);

  const p = kids[1] as DesignNode;
  assert.deepEqual(p.spans, [{ text: "You’ve done " }, { text: "3 of 5", style: { fontWeight: "700" } }, { text: " habits — keep going!\nStreak: " }, { text: "12 days", style: { fontStyle: "italic" } }]);

  const list = kids[2] as DesignNode;
  assert.deepEqual(list.spec, { role: "list", data: "habits[] from the database: name, color, done" });
  const [first, second] = list.children as DesignNode[];
  assert.deepEqual(first.link, { to: "frm_habitdetail1", transition: "push" });
  assert.deepEqual(
    first.children?.map((c) => `${c.type}:${c.tag}:${c.text ?? c.icon ?? ""}`),
    ["box:div:", "text:span:Drink water", "icon:svg:check-circle"],
  );
  assert.equal(first.children?.[2]?.style.fontStyle, undefined, "an <i data-icon> is not italic");
  assert.equal(second.type, "text");
  assert.equal(second.tag, "li");
  assert.equal(second.text, "Read 20 pages");

  const [hero, bad] = [kids[3], kids[4]] as DesignNode[];
  assert.deepEqual([hero.src, hero.alt, hero.style.width, hero.style.height], ["https://images.unsplash.com/photo-1?w=800", "Morning run", "402px", "160px"]);
  assert.equal(bad.src, undefined);
  assert.deepEqual(kids[5]?.attrs, { placeholder: "Email address", inputType: "email" });
  assert.equal(kids[6]?.svg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40" width="100" height="40"><path d="M0 30 L50 10 L100 20" stroke="#5B5BD6" fill="none"/></svg>');

  const nav = kids[7] as DesignNode;
  const [tab, back] = nav.children as DesignNode[];
  assert.deepEqual(tab.children?.map((c) => c.type), ["icon", "text"]);
  assert.equal(tab.attrs?.href, "#");
  assert.deepEqual(back.link, { to: "back", transition: "push" });
  assert.equal(back.text, "Back");

  assert.deepEqual(parsed.warnings.sort(), [
    "An image source was dropped: use an https URL.",
    "class attributes are ignored: write inline styles.",
    "iframe elements were dropped: use an image or a box instead.",
  ]);
  assert.ok(!JSON.stringify(parsed).includes("alert"));
});

test("links that name no frame are dropped with a warning", () => {
  const parsed = parseDesignHtml('<a data-link-to="Nowhere" style="color:red">Go</a>');
  assert.equal(parsed.nodes[0]?.link, undefined);
  assert.match(parsed.warnings[0] ?? "", /Nowhere/);
});

test("several top-level elements are wrapped in a default root", () => {
  const parsed = parseFrameHtml("<h1>Title</h1><p>Body &amp; more</p>");
  assert.equal(parsed.style.display, "flex");
  assert.equal(parsed.style.backgroundColor, "#ffffff");
  assert.deepEqual(parsed.children.map((c) => [c.tag, c.text, c.style.fontSize]), [["h1", "Title", "2em"], ["p", "Body & more", undefined]]);
});

test("whitespace collapses as in a browser, except in pre", () => {
  const [p, pre] = parseDesignHtml("<p>  Hello\n   <b>big</b>   world  </p><pre>\n  a\n    b</pre>").nodes as DesignNode[];
  assert.deepEqual(p.spans, [{ text: "Hello " }, { text: "big", style: { fontWeight: "700" } }, { text: " world" }]);
  assert.equal(pre.text, "  a\n    b");
});

test("text-only buttons become a box with one inheriting text; divs with text become paragraphs", () => {
  const [button, div, chip] = parseDesignHtml('<button style="padding:8px">Sign in</button><div style="color:#333">Hello</div><span style="display:inline-block;width:8px;height:8px;background:red"></span>').nodes as DesignNode[];
  assert.equal(button.type, "box");
  assert.equal(button.name, "Sign in");
  assert.deepEqual(button.children?.map((c) => [c.type, c.tag, c.text, c.style]), [["text", "span", "Sign in", {}]]);
  assert.deepEqual([div.type, div.tag, div.text], ["text", "p", "Hello"]);
  assert.deepEqual([chip.type, chip.tag], ["box", "div"]);
});

test("unclosed p and li, unquoted attributes, comments and tables are handled", () => {
  const nodes = parseDesignHtml(`<!-- note --><p>One<p>Two<ul><li>A<li>B</ul><table style="width:100%"><tr><td>x<td><b>y</b></table>`).nodes;
  assert.deepEqual(nodes.map((n) => `${n.type}:${n.tag}`), ["text:p", "text:p", "box:ul", "box:div"]);
  assert.deepEqual(nodes[2]?.children?.map((c) => c.text), ["A", "B"]);
  const table = nodes[3] as DesignNode;
  assert.equal(table.style.display, "table");
  const row = table.children?.[0] as DesignNode;
  assert.equal(row.style.display, "table-row");
  assert.deepEqual(row.children?.map((c) => c.style.display), ["table-cell", "table-cell"]);
});

test("export → parse keeps ids, names, styles, links and specs", () => {
  const parsed = parseFrameHtml(SCREEN, { resolveLink: () => "frm_newhabit0001" });
  const frame = frameOf(parsed.style, parsed.children);
  const html = frameToHtml(frame, { ids: true });
  const again = parseFrameHtml(html);
  assert.deepEqual(again.children, frame.root.children);
  assert.deepEqual({ ...again.style, width: "402px", height: "874px" }, frame.root.style);
  assert.deepEqual(again.meta, { id: "frm_today000001", name: "Today", screenId: "today", platform: "ios", device: "iphone-16-pro", route: "/today", start: true, notes: "The home screen.", width: 402, height: 874 });
  assert.equal(frameToHtml({ ...frame, root: { ...frame.root, children: again.children } }, { ids: true }), html);
});

test("export without ids parses back to the same look with fresh ids", () => {
  const parsed = parseFrameHtml(SCREEN, { resolveLink: () => "frm_newhabit0001" });
  const frame = frameOf(parsed.style, parsed.children);
  const again = parseFrameHtml(frameToHtml(frame));
  const strip = (nodes: DesignNode[]) => JSON.parse(JSON.stringify(nodes, (k, v) => (k === "id" || k === "name" ? undefined : v)));
  assert.deepEqual(strip(again.children), strip(frame.root.children ?? []));
  assert.ok(again.children.every((c) => !frame.root.children?.some((o) => o.id === c.id)));
});

test("a document export has the viewport, the reset and the fonts the frame uses", () => {
  const parsed = parseFrameHtml(SCREEN, { resolveLink: () => null });
  const doc = frameToHtml(frameOf(parsed.style, parsed.children), { document: true });
  assert.match(doc, /^<!doctype html>/);
  assert.match(doc, /<meta name="viewport" content="width=402, initial-scale=1">/);
  assert.ok(doc.includes(DESIGN_RESET_CSS));
  assert.ok(doc.includes("family=Plus+Jakarta+Sans:wght@400;500;600;700;800"));
  // The reset's default font is always loaded, so text without a font renders as on the canvas.
  assert.ok(doc.includes("family=Inter:wght@"));
  assert.ok(!doc.includes("data-id="));
  assert.equal(googleFontsHref(["Comic Sans"]), null);
  assert.match(designResetCss(".dc-frame"), /^\.dc-frame \{ font-family: Inter/);
  assert.ok(designResetCss(".dc-frame").includes(".dc-frame *, .dc-frame *::before"));
});

test("the reset neutralises what the app's own stylesheet adds on the canvas, and the export loads Inter by itself", () => {
  const scoped = designResetCss(".dz-frame");
  // Headings keep the frame's line height and letter spacing (the app sets its own on h1-h4).
  assert.match(scoped, /\.dz-frame h2[^{]*\{[^}]*line-height: inherit; letter-spacing: inherit/);
  // Code is not the app's grey chip, and has the same size in both (no monospace size quirk).
  assert.match(scoped, /\.dz-frame code[^{]*\{[^}]*font-size: 1em; color: inherit; background: none/);
  // Images and SVGs are not capped at their parent's width, links do not take the app's hover colour.
  assert.match(scoped, /\.dz-frame img, \.dz-frame svg \{ display: block; max-width: none; \}/);
  assert.ok(scoped.includes(".dz-frame a:hover"));
  // The root drops the app's font features.
  assert.match(scoped, /^\.dz-frame \{[^}]*font-feature-settings: normal; text-rendering: auto/);
  const plain = frameToHtml(frameOf({ backgroundColor: "#ffffff" }, [{ id: "n_plain00001", type: "text", tag: "p", name: "Text", style: { fontSize: "16px" }, text: "Hi" }]), { document: true });
  assert.ok(plain.includes("family=Inter:wght@"), "no font named: Inter is still linked");
});

test("nodeToHtml writes spans, hidden nodes and box text; hostile text is escaped", () => {
  const html = nodeToHtml({
    id: "n_aaaaaaaa1",
    type: "text",
    name: "Note",
    tag: "p",
    style: { color: "red" },
    spans: [{ text: "<b>" }, { text: "bold", style: { fontWeight: "700" } }, { text: "link", href: "https://x.example" }, { text: "a\nb", style: { color: "blue" } }],
    hidden: true,
  });
  assert.equal(html, '<p data-name="Note" data-hidden="true" style="color: red; display: none">&lt;b&gt;<strong>bold</strong><a href="https://x.example">link</a><span style="color: blue">a<br>b</span></p>');
  const back = parseDesignHtml(html).nodes[0] as DesignNode;
  assert.equal(back.hidden, true);
  assert.equal(back.style.display, undefined);
});

test("parsing refuses oversize HTML and keeps data-id only when valid and not taken", () => {
  assert.throws(() => parseDesignHtml("x".repeat(1_000_001)), DesignValidationError);
  const nodes = parseDesignHtml('<div data-id="n_keepme0001"></div><div data-id="hero"></div><div data-id="n_taken00001"></div>', { takenIds: ["n_taken00001"] }).nodes;
  assert.equal(nodes[0]?.id, "n_keepme0001");
  assert.match(nodes[1]?.id ?? "", /^n_[a-z0-9]{12}$/);
  assert.notEqual(nodes[2]?.id, "n_taken00001");
  const many = `<div>${"<div></div>".repeat(5001)}</div>`;
  assert.throws(() => parseDesignHtml(many), (e: unknown) => e instanceof DesignValidationError && e.code === "too_many_nodes");
  assert.equal(countNodes(parseFrameHtml("").children[0] ?? { id: "n_x", type: "box", name: "", tag: "div", style: {} }), 1);
});
