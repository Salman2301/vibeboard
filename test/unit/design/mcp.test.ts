// The design canvas's MCP tools through the registry (src/design/mcp.ts): the guide, create, list, read (with the
// current render), update, node edits (all or nothing), delete, build and the resource.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { McpToolResult } from "../../../src/core/context.ts";
import { registerDesignMcp } from "../../../src/design/mcp.ts";
import { OWNER_WRITER } from "../../../src/design/store.ts";
import { findNode, type DesignNode } from "../../../src/shared/design.ts";
import type { DesignSystem } from "../../../src/shared/types.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { FakeMcp } from "../comments/fixtures.ts";
import { frameInput, mcpCall, setup, type Fixture } from "./fixtures.ts";

const DESIGN_SYSTEM = {
  source: "detected",
  files: [],
  tokens: [
    { name: "--brand", value: "#5b5bd6", group: "color", file: "src/styles.css", line: 1, screens: null },
    { name: "--radius-lg", value: "14px", group: "radius", file: "src/styles.css", line: 2, screens: null },
  ],
  components: [{ name: "Button", file: "src/ui/button.tsx", story: false, screens: [] }],
  storybook: null,
  changes: { files: [], screens: [] },
  truncated: false,
} as DesignSystem;

let f: Fixture;
let mcp: FakeMcp;
beforeEach(() => {
  f = setup({ designSystem: DESIGN_SYSTEM });
  mcp = new FakeMcp();
  registerDesignMcp(f.ctx, mcp, f.store);
});
afterEach(() => f.cleanup());

async function call(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const tool = mcp.tools.get(name);
  assert.ok(tool, `tool ${name}`);
  return tool.handler(args, mcpCall());
}
const data = <T = Record<string, unknown>>(r: McpToolResult): T => {
  assert.ok(!r.isError, r.content[0]?.type === "text" ? r.content[0].text : "error");
  return r.structuredContent as T;
};
const text = (r: McpToolResult): string => (r.content[0]?.type === "text" ? r.content[0].text : "");

const SCREEN = `<div style="width:402px;height:874px;background:#fff;display:flex;flex-direction:column;padding:62px 20px 34px;gap:12px">
  <h1 style="font-size:28px;font-weight:700">Habits</h1>
  <button data-link-to="Settings" style="padding:12px;border-radius:12px;background:#111;color:#fff">Open settings</button>
  <svg data-icon="sparkles" width="20" height="20"></svg>
</div>`;

test("every tool of the spec is registered, plus the design resource", () => {
  assert.deepEqual([...mcp.tools.keys()].sort(), ["design_build", "design_create_frame", "design_delete_frame", "design_edit_nodes", "design_guide", "design_list_frames", "design_read_frame", "design_update_frame"]);
  assert.deepEqual(mcp.resources.map((r) => r.uri), ["vibeboard://p/{project}/design"]);
});

test("design_guide teaches the rules and lists devices, icons, tokens, components and frames", async () => {
  f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const guide = text(await call("design_guide", {}));
  for (const needle of ["One root element per frame", "Inline styles only", "data-link-to", "data-action", "iphone-16-pro: iPhone 16 Pro, ios, 402x874, safe area top 62px bottom 34px", "sparkles", "--brand: #5b5bd6", "components (data-component): Button", "Home (frm_", "box-sizing: border-box"]) {
    assert.ok(guide.includes(needle), `guide mentions ${needle}`);
  }
});

test("create, list and read a frame; the read has data-id HTML, links and the render of the current version", async () => {
  const settings = data<{ id: string }>(await call("design_create_frame", { name: "Settings", html: '<div style="width:402px;height:874px"></div>', platform: "ios", device: "iphone-16-pro" }));
  const created = data<{ id: string; screenId: string; position: string; warnings: string[]; updatedBy: string }>(
    await call("design_create_frame", { name: "Habits", html: SCREEN, device: "iphone-16-pro", route: "/habits", notes: "Today's habits.", start: true, task_id: "task-7" }),
  );
  assert.equal(created.screenId, "habits");
  assert.equal(created.position, "522,0");
  assert.deepEqual(created.warnings, []);
  assert.equal(created.updatedBy, "agent (task task-7)");
  const frame = f.store.get("p1", created.id);
  assert.deepEqual(frame.updatedBy, { kind: "agent", taskId: "task-7" });
  assert.equal(frame.start, true);
  assert.equal(frame.root.children?.[1]?.link?.to, settings.id);

  const list = data<{ frames: { name: string; nodes: number }[] }>(await call("design_list_frames", {}));
  assert.deepEqual(list.frames.map((x) => [x.name, x.nodes]), [["Settings", 1], ["Habits", 5]]);

  let read = await call("design_read_frame", { frame_id: "habits" });
  const view = data<{ html: string; links: { to: string }[]; render: string }>(read);
  assert.ok(view.html.includes(`data-id="${frame.id}"`));
  assert.equal(view.links[0]?.to, `Settings (${settings.id})`);
  assert.match(view.render, /none/);
  assert.equal(read.content.length, 1);

  f.store.putSnapshot("p1", frame.id, frame.version, solidPng(2, 2, [1, 2, 3, 255]));
  read = await call("design_read_frame", { frame_id: frame.id });
  assert.equal(read.content[1]?.type, "image");
  assert.equal((await call("design_read_frame", { frame_id: "Nope" })).isError, true);
});

test("design_create_frame reports what the HTML lost", async () => {
  const r = data<{ warnings: string[] }>(await call("design_create_frame", { name: "X", html: '<div class="p-4" style="width:400px;height:300px"><svg data-icon="unicorn"></svg><a data-link-to="Later">Go</a></div>' }));
  assert.equal(r.warnings.length, 3);
  assert.equal((await call("design_create_frame", { name: "Y", html: "" })).isError, true);
  assert.equal((await call("design_create_frame", { name: "Y", html: "<p>x</p>", device: "nokia" })).isError, true);
});

test("design_update_frame replaces the content (data-id keeps nodes) and changes device and meta", async () => {
  const { id } = data<{ id: string }>(await call("design_create_frame", { name: "Habits", html: SCREEN, device: "iphone-16-pro" }));
  const frame = f.store.get("p1", id);
  const title = frame.root.children?.[0] as DesignNode;
  const html = `<div style="width:402px;height:874px;background:#000"><h1 data-id="${title.id}" style="font-size:30px">Today</h1></div>`;
  const r = data<{ version: number; size: string }>(await call("design_update_frame", { frame_id: id, html, device: "pixel-9", name: "Today", screen_id: "today", route: "/" }));
  assert.equal(r.version, 2);
  assert.equal(r.size, "412x923");
  const updated = f.store.get("p1", id);
  assert.deepEqual([updated.name, updated.platform, updated.screenId, updated.route], ["Today", "android", "today", "/"]);
  assert.equal(updated.root.children?.length, 1);
  assert.equal(updated.root.children?.[0]?.id, title.id);
  assert.equal(updated.root.style.width, "412px");
  f.store.create("p1", frameInput("Other", { screenId: "other" }), OWNER_WRITER);
  assert.match(text(await call("design_update_frame", { frame_id: id, screen_id: "other" })), /taken/);
});

test("design_edit_nodes edits text, style, links and specs, inserts and replaces HTML, and saves nothing when one edit fails", async () => {
  const settings = f.store.create("p1", frameInput("Settings"), OWNER_WRITER);
  const { id } = data<{ id: string }>(await call("design_create_frame", { name: "Habits", html: SCREEN, device: "iphone-16-pro" }));
  const frame = f.store.get("p1", id);
  const [title, button, icon] = frame.root.children as DesignNode[];
  const r = await call("design_edit_nodes", {
    frame_id: id,
    task_id: "task-3",
    edits: [
      { node_id: title.id, text: "Today", style: { fontSize: 32, "font-weight": "", color: "#5b5bd6" } },
      { node_id: button.id, text: "Settings", link_to: "", spec: { action: "Open settings" } },
      { node_id: icon.id, html: '<svg data-icon="star" width="24" height="24" style="color:gold"></svg>' },
      { node_id: frame.id, insert_html: '<p style="font-size:14px">3 of 5 done</p>', position: "last" },
      { node_id: title.id, insert_html: '<span style="font-size:12px">Tuesday</span>', position: "before" },
      { node_id: button.id, link_to: "Settings", link_transition: "modal" },
    ],
  });
  const edited = f.store.get("p1", id);
  assert.ok(!r.isError, text(r));
  assert.equal(edited.version, 2);
  assert.deepEqual(edited.updatedBy, { kind: "agent", taskId: "task-3" });
  const t = findNode(edited.root, title.id) as DesignNode;
  assert.equal(t.text, "Today");
  assert.deepEqual(t.style, { fontSize: "32px", color: "#5b5bd6" });
  const b = findNode(edited.root, button.id) as DesignNode;
  assert.equal(b.children?.[0]?.text, "Settings");
  assert.deepEqual(b.link, { to: settings.id, transition: "modal" });
  assert.deepEqual(b.spec, { action: "Open settings" });
  const star = findNode(edited.root, icon.id) as DesignNode;
  assert.equal(star.icon, "star");
  assert.deepEqual(edited.root.children?.map((c) => c.text ?? c.icon ?? c.tag), ["Tuesday", "Today", "button", "star", "3 of 5 done"]);

  const failed = await call("design_edit_nodes", { frame_id: id, edits: [{ node_id: title.id, text: "Lost" }, { node_id: "n_missing00001", text: "x" }] });
  assert.equal(failed.isError, true);
  assert.match(text(failed), /No node n_missing00001/);
  assert.equal((findNode(f.store.get("p1", id).root, title.id) as DesignNode).text, "Today");
  assert.equal(f.store.get("p1", id).version, 2);
  assert.equal((await call("design_edit_nodes", { frame_id: id, edits: [{ node_id: frame.id, delete: true }] })).isError, true);
  assert.equal((await call("design_edit_nodes", { frame_id: id, edits: [{ node_id: title.id }] })).isError, true);
  assert.ok(!(await call("design_edit_nodes", { frame_id: id, edits: [{ node_id: title.id, delete: true }] })).isError);
  assert.equal(findNode(f.store.get("p1", id).root, title.id), null);
});

test("design_delete_frame and design_build; the resource lists the frames", async () => {
  const a = f.store.create("p1", frameInput("A"), OWNER_WRITER);
  const b = f.store.create("p1", frameInput("B"), OWNER_WRITER);
  const built = data<{ task: { number: number } }>(await call("design_build", { frame_ids: ["A", b.id], scope: "full", notes: "Use SQLite" }));
  assert.equal(built.task.number, 1);
  assert.deepEqual(f.launches[0]?.args.design, { frameIds: [a.id, b.id], scope: "full", notes: "Use SQLite" });
  assert.equal(f.launches[0]?.by.kind, "agent");
  assert.equal(f.store.get("p1", a.id).build?.taskNumber, 1);
  assert.equal((await call("design_build", { frame_ids: ["Nope"] })).isError, true);

  assert.ok(!(await call("design_delete_frame", { frame_id: a.id })).isError);
  assert.equal(f.store.list("p1").length, 1);
  const [resource] = mcp.resources;
  const contents = await resource!.read("vibeboard://p/demo/design", { project: "demo" });
  assert.deepEqual((JSON.parse(contents[0]?.text ?? "{}") as { frames: { id: string }[] }).frames.map((x) => x.id), [b.id]);
});

test("a tool write applies on top of the newest version when another writer saved in between", async () => {
  const frame = f.store.create("p1", frameInput("A"), OWNER_WRITER);
  // Another writer moves the frame on between the tool's read and its save.
  const original = f.store.update.bind(f.store);
  f.store.update = (projectId, frameId, change, by) => {
    f.store.put(projectId, frameId, { frame: { ...f.store.get(projectId, frameId), name: "Owner edit" }, baseVersion: null }, OWNER_WRITER);
    return original(projectId, frameId, change, by);
  };
  const r = await call("design_update_frame", { frame_id: frame.id, name: "Agent edit" });
  // update() re-reads the current version, so the agent's change still applies on top.
  assert.ok(!r.isError);
  assert.equal(f.store.get("p1", frame.id).name, "Agent edit");
});
