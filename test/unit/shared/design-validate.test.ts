// The design canvas's sanitizers (src/shared/design-validate.ts) against hostile and odd input: script URLs, event
// handlers, url() schemes, expression(), markup in styles, oversize values, deep trees and bad ids.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_DEPTH, MAX_NODES_PER_FRAME, MAX_TEXT, type DesignNode } from "../../../src/shared/design.ts";
import {
  DesignValidationError,
  decodeEntities,
  parseCssDeclarations,
  safeCssValue,
  safeHref,
  safeImageUrl,
  sanitizeFrameInput,
  sanitizeNode,
  sanitizeStyle,
  sanitizeSvg,
  tokenizeMarkup,
} from "../../../src/shared/design-validate.ts";

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof DesignValidationError, `expected a DesignValidationError, got ${String(err)}`);
    return err.code;
  }
  throw new Error("expected it to throw");
};

test("sanitizeStyle keeps whitelisted properties, converts numbers and kebab-case, drops the rest", () => {
  const style = sanitizeStyle({ width: 120, opacity: 0.5, "font-size": "14px", fontWeight: 600, color: "#111", content: "'x'", behavior: "url(x.htc)", WebkitAppearance: "none", zIndex: 3 });
  assert.deepEqual(style, { width: "120px", opacity: "0.5", fontSize: "14px", fontWeight: "600", color: "#111", zIndex: "3" });
  assert.deepEqual(sanitizeStyle(null), {});
  assert.deepEqual(sanitizeStyle(["color"]), {});
  assert.deepEqual(sanitizeStyle({ width: Number.NaN, height: Infinity }), {});
});

test("the inset shorthand becomes top, right, bottom and left, and a later side still wins", () => {
  assert.deepEqual(sanitizeStyle({ position: "absolute", inset: 0 }), { position: "absolute", top: "0px", right: "0px", bottom: "0px", left: "0px" });
  assert.deepEqual(sanitizeStyle({ inset: "8px 16px" }), { top: "8px", right: "16px", bottom: "8px", left: "16px" });
  assert.deepEqual(sanitizeStyle({ inset: "auto 0 calc(100% - 4px)" }), { top: "auto", right: "0", bottom: "calc(100% - 4px)", left: "0" });
  assert.deepEqual(sanitizeStyle({ inset: "0", left: "auto" }), { top: "0", right: "0", bottom: "0", left: "auto" });
  assert.deepEqual(sanitizeStyle({ left: "4px", inset: "1px 2px 3px 9px" }), { left: "9px", top: "1px", right: "2px", bottom: "3px" });
  assert.deepEqual(sanitizeStyle({ inset: "1px 2px 3px 4px 5px" }), {});
  assert.deepEqual(sanitizeStyle({ inset: "0 url(javascript:x)" }), {});
  assert.deepEqual(sanitizeStyle({ inset: "expression (alert(1))" }), {});
});

test("sanitizeStyle drops script URLs, expression(), markup, escapes, comments, braces and !important", () => {
  const hostile = {
    background: "url(javascript:alert(1))",
    backgroundImage: "url('http://ok.example/a.png'), url(file:///etc/passwd)",
    width: "expression(alert(1))",
    color: "red; position: fixed",
    height: "10px</style><script>",
    left: "\\75rl(x)",
    top: "1px /* hi */",
    right: "1px !important",
    margin: "0 }",
    filter: "image-set('https://x/a.png' 1x)",
    border: "1px solid var(--x)",
    fontFamily: '"Helvetica Neue", Arial',
    outline: "-moz-binding: url(x)",
  };
  assert.deepEqual(sanitizeStyle(hostile), { border: "1px solid var(--x)", fontFamily: '"Helvetica Neue", Arial' });
});

test("url() accepts https, data:image and project attachments, rewritten with double quotes", () => {
  assert.equal(safeCssValue("url(https://images.example.com/a.png) center / cover"), 'url("https://images.example.com/a.png") center / cover');
  assert.equal(safeCssValue("url('data:image/png;base64,iVBORw0KGgo=')"), 'url("data:image/png;base64,iVBORw0KGgo=")');
  assert.equal(safeCssValue("url(/api/p/demo/attachments/att_123)"), 'url("/api/p/demo/attachments/att_123")');
  assert.equal(safeCssValue("url(data:text/html;base64,PHNjcmlwdD4=)"), null);
  assert.equal(safeCssValue("url(//evil.example/x.png)"), null);
  assert.equal(safeCssValue("url(#grad)", "fragments"), 'url("#grad")');
  assert.equal(safeCssValue("url(https://x.example/a.png)", "fragments"), null);
  assert.equal(safeCssValue("\u00010\u0001"), null);
  assert.equal(safeImageUrl("javascript:alert(1)"), null);
  assert.equal(safeImageUrl(`data:image/png;base64,${"A".repeat(700_000)}`), null);
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("//evil.example"), null);
  assert.equal(safeHref("mailto:a@b.co"), "mailto:a@b.co");
});

test("an oversize style value is dropped", () => {
  assert.deepEqual(sanitizeStyle({ boxShadow: `0 0 1px ${"#000 ".repeat(400)}`, color: "red" }), { color: "red" });
});

test("sanitizeSvg keeps geometry and presentation, drops script, handlers, foreignObject, external refs", () => {
  const svg = sanitizeSvg(
    `<svg viewBox="0 0 10 10" onload="alert(1)" width="10"><script>alert(1)</script><a href="javascript:x"><path d="M0 0h10"/></a>` +
      `<linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient><rect fill="url(#g)" style="fill: url(https://evil/x); stroke: red" width="5" height="5"/>` +
      `<foreignObject><div>x</div></foreignObject><use href="https://evil/x.svg#a"/><image href="https://x/y.png"/><text x="1">a &lt; b</text></svg>`,
  );
  assert.equal(
    svg,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10"><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient><rect fill="url(&quot;#g&quot;)" style="stroke: red" width="5" height="5"/><text x="1">a &lt; b</text></svg>`,
  );
  assert.equal(code(() => sanitizeSvg("<div>no svg</div>")), "invalid_svg");
  assert.equal(code(() => sanitizeSvg(`<svg>${"x".repeat(200_001)}</svg>`)), "too_large");
  assert.equal(code(() => sanitizeSvg(42)), "invalid_svg");
});

test("sanitizeSvg writes href once when an element carries both href and xlink:href", () => {
  const svg = sanitizeSvg(
    `<svg><linearGradient id="a"/><linearGradient id="b" href="#a" xlink:href="#c" x1="1"/><linearGradient id="d" xlink:href="#a"/></svg>`,
  );
  assert.equal(
    svg,
    `<svg xmlns="http://www.w3.org/2000/svg"><linearGradient id="a"/><linearGradient id="b" href="#a" x1="1"/><linearGradient id="d" href="#a"/></svg>`,
  );
  assert.equal(svg.match(/href=/g)?.length, 2);
});

test("sanitizeNode normalises tags, drops unknown props, refuses bad ids and replaces repeated ones", () => {
  const node = sanitizeNode({
    id: "n_abcdefgh1",
    type: "box",
    tag: "marquee",
    name: "  Card\n\n",
    onclick: "alert(1)",
    style: { padding: "12px", background: "url(javascript:x)" },
    children: [
      { id: "n_child00001", type: "text", tag: "h2", text: "Hi", spans: "nope" },
      { id: "n_child00001", type: "image", src: "javascript:alert(1)", alt: "x" },
      { type: "icon", icon: "../../etc" },
      { type: "input", tag: "textarea", attrs: { placeholder: "Note", inputType: "evil", value: "v", href: "javascript:x" } },
      { type: "text", tag: "a", text: "Go", attrs: { href: "https://example.com" }, link: { to: "frm_abcdefgh12", transition: "spin" }, spec: { role: " button ", action: "", notes: "x" } },
      { id: "frm_pastedframe1", type: "box" },
    ],
  });
  assert.equal(node.tag, "div");
  assert.equal(node.name, "Card");
  assert.deepEqual(node.style, { padding: "12px" });
  assert.equal((node as unknown as Record<string, unknown>).onclick, undefined);
  const [text, image, icon, input, link, pasted] = node.children as DesignNode[];
  assert.equal(text.text, "Hi");
  assert.equal(text.spans, undefined);
  assert.notEqual(image.id, "n_child00001");
  assert.equal(image.src, undefined);
  assert.equal(icon.icon, "help-circle");
  assert.match(icon.id, /^n_[a-z0-9]{12}$/);
  assert.deepEqual(input.attrs, { placeholder: "Note", value: "v" });
  assert.deepEqual(link.attrs, { href: "https://example.com" });
  assert.deepEqual(link.link, { to: "frm_abcdefgh12", transition: "push" });
  assert.deepEqual(link.spec, { role: "button", notes: "x" });
  assert.match(pasted.id, /^n_/);

  assert.equal(code(() => sanitizeNode({ id: "<script>", type: "box" })), "invalid_id");
  assert.equal(code(() => sanitizeNode({ id: "n_SHOUT1234", type: "box" })), "invalid_id");
  assert.equal(code(() => sanitizeNode({ type: "video" })), "invalid_node");
  assert.equal(code(() => sanitizeNode("box")), "invalid_node");
  assert.equal(code(() => sanitizeNode({ type: "text", text: "x".repeat(MAX_TEXT + 1) })), "too_large");
  assert.equal(code(() => sanitizeNode({ type: "svg", svg: "<p>x</p>" })), "invalid_svg");
});

test("a box with absolute children becomes position: relative", () => {
  const node = sanitizeNode({ type: "box", style: {}, children: [{ type: "box", style: { position: "absolute", left: "4px" } }] });
  assert.equal(node.style.position, "relative");
});

test("trees deeper than MAX_DEPTH or larger than MAX_NODES_PER_FRAME are refused", () => {
  let deep: Record<string, unknown> = { type: "box" };
  for (let i = 0; i < MAX_DEPTH + 2; i++) deep = { type: "box", children: [deep] };
  assert.equal(code(() => sanitizeNode(deep)), "too_deep");
  const wide = { type: "box", children: Array.from({ length: MAX_NODES_PER_FRAME + 1 }, () => ({ type: "box" })) };
  assert.equal(code(() => sanitizeNode(wide)), "too_many_nodes");
});

test("sanitizeFrameInput forces the root to the frame: id, size, position; defaults the screen id from the name", () => {
  const frame = sanitizeFrameInput({
    id: "frm_abcdefgh12",
    name: "Sign in · Step 2",
    platform: "ios",
    device: "iphone-16-pro",
    x: 5e9,
    y: "12",
    width: 1,
    root: { id: "frm_other00000", type: "box", style: { width: "10px", height: "10px", margin: "0 auto", position: "absolute", background: "#fff" }, children: [] },
    version: 99,
    evil: true,
  });
  assert.equal(frame.id, "frm_abcdefgh12");
  assert.equal(frame.root.id, "frm_abcdefgh12");
  assert.equal(frame.screenId, "sign-in-step-2");
  assert.equal(frame.width, 16);
  assert.equal(frame.height, 874);
  assert.equal(frame.x, 1_000_000);
  assert.equal(frame.y, 12);
  assert.deepEqual(frame.root.style, { position: "relative", background: "#fff", width: "16px", height: "874px" });
  assert.equal((frame as unknown as Record<string, unknown>).version, undefined);
  assert.equal(sanitizeFrameInput({ name: "Home", screenId: "Home Screen!" }).screenId, "home-screen");
  assert.equal(sanitizeFrameInput({ name: "x", device: "nokia-3310" }).device, null);
  assert.match(sanitizeFrameInput({}).id, /^frm_[a-z0-9]{12}$/);
  assert.equal(code(() => sanitizeFrameInput({ id: "frame-1" })), "invalid_id");
  assert.equal(code(() => sanitizeFrameInput({ root: { type: "text", text: "x" } })), "invalid_frame");
  assert.equal(code(() => sanitizeFrameInput({ notes: "x".repeat(9000) })), "too_large");
  assert.equal(code(() => sanitizeFrameInput(null)), "invalid_frame");
});

test("the tokenizer and entity decoder tolerate real-world markup", () => {
  assert.equal(decodeEntities("a &amp; b &lt;3 &copy &#x1F600; &#128512; &nbsp;&bogus; &#0;"), "a & b <3 © 😀 😀  &bogus; �");
  const tokens = tokenizeMarkup(`<!doctype html><!-- c --><p class=x data-a='1' hidden>Hi<br/>there</p><script>if (a<b) x()</script>< not a tag`);
  assert.deepEqual(
    tokens.map((t) => (t.kind === "start" ? `<${t.name} ${t.attrs.map(([k, v]) => `${k}=${v}`).join(",")}${t.selfClosing ? "/" : ""}>` : t.kind === "end" ? `</${t.name}>` : t.text)),
    ["<p class=x,data-a=1,hidden=>", "Hi", "<br />", "there", "</p>", "<script >", "if (a<b) x()", "</script>", "<", " not a tag"],
  );
  assert.deepEqual(parseCssDeclarations("color: red; background: url(data:image/png;base64,AAA=); ;bad; font-family: 'a;b'"), [
    ["color", "red"],
    ["background", "url(data:image/png;base64,AAA=)"],
    ["font-family", "'a;b'"],
  ]);
});
