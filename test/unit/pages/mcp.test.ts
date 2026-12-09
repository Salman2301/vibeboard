import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { McpCallCtx, McpRegistry, McpToolDef } from "../../../src/core/context.ts";
import type { Project, Task } from "../../../src/shared/types.ts";
import { registerPagesMcp } from "../../../src/pages/mcp.ts";
import { OWNER, makeTask, setup, update, type Fixture } from "./fixtures.ts";

let f: Fixture;
let tools: Map<string, McpToolDef>;
beforeEach(() => {
  f = setup();
  tools = new Map();
  const mcp = { tool: (def: McpToolDef) => tools.set(def.name, def), resource() {}, prompt() {}, resourceUpdated() {}, listChanged() {} };
  registerPagesMcp(mcp as unknown as McpRegistry, f.pages);
});
afterEach(() => f.cleanup());

function call(name: string, args: Record<string, unknown>, task: Task | null = null) {
  const mc: McpCallCtx = {
    cwd: null,
    clientName: "test",
    project: () => f.project as Project,
    task: () => task,
    progress() {},
    log() {},
    signal: new AbortController().signal,
    author: { kind: "agent", name: "Claude" },
  };
  return (tools.get(name) as McpToolDef).handler(args, mc);
}

test("list_boards lists the base page and work pages with links", async () => {
  await f.pages.create("p1", { kind: "work", title: "Billing" }, OWNER);
  const result = await call("list_boards", {});
  const boards = (result.structuredContent as { boards: { slug: string; link: string }[] }).boards;
  assert.deepEqual(
    boards.map((b) => [b.slug, b.link]),
    [
      ["main", "http://127.0.0.1:0/p/demo/board"],
      ["billing", "http://127.0.0.1:0/p/demo/work/billing"],
    ],
  );
});

test("set_board_scope works on the calling task's work page, and says so when there is none", async () => {
  f.tasks.add(makeTask("t1", 5));
  const task = update(f, "t1", { state: "working" });
  const result = await call("set_board_scope", { screens: ["billing"], reason: "the plan box", mode: "set" }, task);
  assert.equal(result.isError, undefined);
  assert.deepEqual(f.pages.forTask("t1")?.scope, { screens: ["billing"], flows: [], reason: "the plan box", by: "agent" });
  const bad = await call("set_board_scope", { screens: ["nope"], reason: "x" }, task);
  assert.equal(bad.isError, true);
  assert.match((bad.content[0] as { text: string }).text, /Unknown screen id/);
  const none = await call("set_board_scope", { screens: ["billing"], reason: "x" }, null);
  assert.equal(none.isError, true);
});

test("report_frontier and list_frontier use the base page; destructive routes are reported as skipped", async () => {
  const explore = makeTask("t2", 6, { kind: "explore", pageId: f.pages.basePage("p1").id });
  f.tasks.add(explore);
  const reported = await call("report_frontier", { items: [{ route: "/reports/2026" }, { route: "/sign-out" }] }, explore);
  assert.match((reported.content[0] as { text: string }).text, /1 frontier item\(s\) on main \(1 skipped/);
  const listed = await call("list_frontier", {});
  assert.deepEqual(
    (listed.structuredContent as { items: { route: string; state: string }[] }).items.map((i) => [i.route, i.state]),
    [["/reports/:id", "open"]],
  );
  const wrong = await call("list_frontier", { state: ["gone"] });
  assert.equal(wrong.isError, true);
});
