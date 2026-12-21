// Pasting design JSON onto the canvas (web/src/design/payload.ts): the system clipboard can hold anything, so what a
// paste inserts has been through the daemon's sanitizers. Markup that would run script in the owner's browser (SVG
// comments or processing instructions that break out of the SVG, style elements, javascript: links) never reaches
// the canvas; ordinary copied nodes and frames come through unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLIPBOARD_MARKER, parsePayload } from "../../../web/src/design/payload.ts";

const payload = (nodes: unknown[], frames: unknown[] = []): string => JSON.stringify({ marker: CLIPBOARD_MARKER, frames, nodes });

const ATTACK = /onerror|<img|<!--|<\?|<script|javascript:/i;

test("text that is not vibeboard design JSON is not a payload", () => {
  assert.equal(parsePayload("hello"), null);
  assert.equal(parsePayload(`{"marker":"${CLIPBOARD_MARKER}"`), null);
  assert.equal(parsePayload(JSON.stringify({ marker: CLIPBOARD_MARKER, frames: "x", nodes: [] })), null);
  assert.equal(parsePayload(JSON.stringify({ marker: "other", frames: [], nodes: [], note: CLIPBOARD_MARKER })), null);
});

test("an SVG whose comment or processing instruction would break out into live HTML is cleaned", () => {
  const comment = '<svg xmlns="http://www.w3.org/2000/svg"><!--><img src=x onerror=alert(1)>--><path d="M0 0h4"/></svg>';
  const pi = '<svg xmlns="http://www.w3.org/2000/svg"><?x ><img src=x onerror=alert(1)>?><circle cx="2" cy="2" r="2"/></svg>';
  const p = parsePayload(payload([comment, pi].map((svg) => ({ type: "svg", tag: "svg", name: "Vector", style: { width: "24px", height: "24px" }, svg }))));
  assert.ok(p);
  for (const node of p.nodes) {
    assert.equal(node.type, "svg");
    assert.doesNotMatch(node.svg ?? "", ATTACK);
  }
  // The shapes after a comment survive; after a hostile processing instruction the rest may go too (never less safe).
  assert.match(p.nodes[0]?.svg ?? "", /<path/);
});

test("a style element, a javascript: link and a script URL in an image are dropped or neutralised", () => {
  const p = parsePayload(
    payload([
      { type: "box", tag: "style", name: "Box", style: {}, text: "body{outline:5px solid red}" },
      { type: "text", tag: "a", name: "Link", style: {}, text: "Open", attrs: { href: "javascript:alert(1)" } },
      { type: "image", tag: "img", name: "Image", style: { width: "40px", height: "40px" }, src: "javascript:alert(1)" },
    ]),
  );
  assert.ok(p);
  assert.notEqual(p.nodes[0]?.tag, "style");
  for (const node of p.nodes) assert.doesNotMatch(JSON.stringify(node), /javascript:/i);
});

test("nodes the sanitizers refuse are left out, and a payload with nothing left is null", () => {
  assert.equal(parsePayload(payload([42, "x", null])), null);
  const p = parsePayload(payload([42, { type: "text", tag: "p", name: "Title", style: { fontSize: "20px" }, text: "Hi" }]));
  assert.equal(p?.nodes.length, 1);
});

test("ordinary copied nodes and frames come through with their content", () => {
  const node = { id: "n_title000001", type: "text", tag: "h1", name: "Title", style: { fontSize: "28px", fontWeight: "700", color: "#111111" }, text: "Today" };
  const frame = {
    id: "frm_copy00000001",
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
    route: null,
    start: true,
    notes: "",
    root: { id: "frm_copy00000001", type: "box", tag: "div", name: "Today", style: { width: "402px", height: "874px", backgroundColor: "#ffffff" }, children: [node] },
  };
  const p = parsePayload(payload([node], [frame]));
  assert.ok(p);
  assert.equal(p.nodes[0]?.text, "Today");
  assert.equal(p.nodes[0]?.style.fontSize, "28px");
  assert.equal(p.frames[0]?.name, "Today");
  assert.equal(p.frames[0]?.root.children?.[0]?.text, "Today");
  assert.equal(p.frames[0]?.version, 0);
  assert.equal(p.frames[0]?.build, null);
});
