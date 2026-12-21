// The design canvas's thread kinds (docs/plans/design-canvas.md, "The threads"): design (the AI designer) runs in the
// project root with no worktree, draws over MCP and ends answered without a capture; build forks like a change, marks
// its frames built, hands the frames' HTML to the agent and captures the frames' screens at turn end.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DesignService, RequestCtx, Router } from "../../../src/core/context.ts";
import { HttpError } from "../../../src/core/context.ts";
import { newFrameRoot, type DesignBuildInfo, type DesignFrame, type DesignFrameExport } from "../../../src/shared/design.ts";
import { PROMPT_META } from "../../../src/tasks/prompt-meta.ts";
import { registerTaskRoutes } from "../../../src/tasks/routes.ts";
import { capHtml, MAX_BUILD_HTML } from "../../../src/tasks/vars.ts";
import { owner, taskHarness } from "../../helpers/task-harness.ts";

function frame(id: string, name: string, opts: Partial<DesignFrame> = {}): DesignFrame {
  const width = opts.width ?? 412;
  const height = opts.height ?? 839;
  return {
    id,
    name,
    kind: "screen",
    x: 0,
    y: 0,
    width,
    height,
    device: "mobile-web",
    platform: "web",
    screenId: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    appId: null,
    route: null,
    start: false,
    notes: "",
    root: newFrameRoot(id, width, height),
    build: null,
    updatedBy: { kind: "owner", taskId: null },
    version: 1,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...opts,
  };
}

const HOME = frame("frm_home0001", "Home", { route: "/", start: true, notes: "Today's habits, done ones last." });
const HABIT = frame("frm_habit0001", "Habit");
const SETTINGS = frame("frm_settings01", "Settings");
const KIT = frame("frm_kit000001", "Buttons", { kind: "component" });

/** A DesignService over fixed frames that records markBuilt calls; `html` overrides a frame's exported HTML. */
function designStub(frames: DesignFrame[], html: Record<string, string> = {}) {
  const marked: { projectId: string; frameIds: string[]; build: DesignBuildInfo }[] = [];
  const get = (_projectId: string, id: string): DesignFrame => {
    const found = frames.find((f) => f.id === id);
    if (!found) throw new HttpError(404, `Unknown frame "${id}"`, "unknown_frame");
    return found;
  };
  const service: DesignService = {
    list: () => frames,
    get,
    exportFrames: (projectId, ids): DesignFrameExport[] =>
      ids.map((id) => {
        const f = get(projectId, id);
        return {
          id: f.id,
          name: f.name,
          kind: f.kind,
          platform: f.platform,
          device: f.device,
          width: f.width,
          height: f.height,
          screenId: f.screenId,
          appId: f.appId,
          route: f.route,
          start: f.start,
          notes: f.notes,
          html: html[f.id] ?? `<div data-id="${f.id}" style="width: ${f.width}px"><h1>${f.name} screen</h1></div>`,
          links: f.id === HOME.id ? [{ from: "Habit row", nodeId: "n_row0000001", to: HABIT.id, transition: "push" }] : [],
          specs: f.id === HOME.id ? [{ nodeId: "n_list000001", name: "Habit list", spec: { role: "list", data: "habits[] from the database: name, streak" }, component: "HabitRow" }] : [],
          components: f.id === HOME.id ? ["HabitRow"] : [],
          version: f.version,
        };
      }),
    markBuilt: (projectId, frameIds, build) => {
      marked.push({ projectId, frameIds: [...frameIds], build });
    },
    snapshot: async () => null,
  };
  return { service, marked };
}

function harness(opts: { connected?: boolean; frames?: DesignFrame[]; html?: Record<string, string>; noDesign?: boolean } = {}) {
  const h = taskHarness({ connected: opts.connected ?? true });
  const stub = designStub(opts.frames ?? [HOME, HABIT, SETTINGS, KIT], opts.html);
  if (!opts.noDesign) h.ctx.services.design = stub.service;
  const prewarms: Record<string, unknown>[] = [];
  Object.assign(h.runner, {
    prewarm: async (input: Record<string, unknown>) => {
      prewarms.push(input);
    },
  });
  return { ...h, marked: stub.marked, prewarms };
}

const launched = (h: { launches: Record<string, unknown>[] }, i = 0) => h.launches[i] as { prompt: string; workspace: { type: string }; runtimeMode: string | null; title: string; attachments: { path: string; name: string }[] };

// ---------------------------------------------------------------- design

test("a design thread runs in the project root with no worktree, always approval-required, and is not prewarmed", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "design", { text: "A habit tracker\nwith streaks", design: { platform: "ios" }, runtimeMode: "full-access" }, owner);
    assert.equal(task.kind, "design");
    assert.equal(task.mode, "root");
    assert.equal(task.branch, null);
    assert.equal(task.worktreePath, h.project.root);
    assert.equal(task.title, "Design: A habit tracker");
    // It works in the main checkout: whatever mode is asked, the agent asks before it touches a file there.
    assert.equal(task.runtimeMode, "approval-required");
    assert.equal(launched(h).workspace.type, "root");
    assert.equal(launched(h).runtimeMode, "approval-required");
    assert.deepEqual(h.prewarms, [], "nothing to warm: it captures nothing");
    assert.deepEqual(h.tasks.launcher.jobArgs(task.id).design, { frameIds: [], platform: "ios", device: "iphone-16-pro" });
    // Without one asked too.
    const plain = await h.tasks.launch(h.project.id, "design", { text: "A settings screen" }, owner);
    assert.equal(plain.runtimeMode, "approval-required");
  } finally {
    h.cleanup();
  }
});

test("the design and question prompts take no runtime mode; the others still do", () => {
  const h = harness();
  try {
    for (const name of ["design", "question"] as const) {
      assert.throws(
        () => h.core.prompts.set(name, "Draw it.", "machine", undefined, { runtimeMode: "full-access" }),
        (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === "invalid_runtime_mode",
      );
      assert.equal(h.core.prompts.set(name, "Draw it.", "machine", undefined, { runtimeMode: null }).runtimeMode, null);
    }
    assert.equal(h.core.prompts.set("build", "Build it.", "machine", undefined, { runtimeMode: "auto" }).runtimeMode, "auto");
  } finally {
    h.cleanup();
  }
});

test("a design thread's prompt has the request, the device, the frames to rework and the rest of the canvas", async () => {
  const h = harness();
  try {
    await h.tasks.launch(h.project.id, "design", { text: "Make Home calmer", design: { frameIds: [HOME.id], device: "mobile-web" } }, owner);
    const prompt = launched(h).prompt;
    assert.match(prompt, /Make Home calmer/);
    assert.match(prompt, /design_guide \(project demo\)/);
    assert.match(prompt, /New frames: web, sized for Mobile \(web\) \(412×839\)/);
    assert.match(prompt, /Rework these frames[\s\S]*- Home \(frame frm_home0001, screen home, web, 412×839\)/);
    assert.match(prompt, /Already on the canvas[\s\S]*- Habit \(frame frm_habit0001, screen habit, web\)[\s\S]*- Buttons \(frame frm_kit000001, component, web\)/);
    assert.doesNotMatch(prompt.split("Already on the canvas")[1] ?? "", /frm_home0001/, "the frame to rework is not listed twice");
    assert.match(prompt, /task_id tsk_/);
    assert.doesNotMatch(prompt, /\{\{|\}\}/, "every tag rendered");
  } finally {
    h.cleanup();
  }
});

test("a design thread with frames and no text reworks them, titled after them", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "design", { design: { frameIds: [HOME.id, HABIT.id, SETTINGS.id] } }, owner);
    assert.equal(task.title, "Design: Home, Habit +1");
    assert.match(launched(h).prompt, /asks you to rework the frames below/);
    assert.deepEqual(h.tasks.launcher.jobArgs(task.id).design?.platform, "web", "the frames' platform");
  } finally {
    h.cleanup();
  }
});

test("design validation: text or frames, frames that exist, a device of the platform, a canvas", async () => {
  const h = harness();
  try {
    const code = (c: string, status?: number) => (e: HttpError) => e.code === c && (status === undefined || e.status === status);
    await assert.rejects(h.tasks.launch(h.project.id, "design", { text: "  " }, owner), code("text_required", 400));
    await assert.rejects(h.tasks.launch(h.project.id, "design", { text: "x", design: { frameIds: ["frm_gone00001"] } }, owner), code("unknown_frame", 404));
    await assert.rejects(h.tasks.launch(h.project.id, "design", { text: "x", design: { platform: "android", device: "iphone-16-pro" } }, owner), code("invalid_device", 400));
    await assert.rejects(h.tasks.launch(h.project.id, "design", { text: "x", design: { platform: "desktop" as never } }, owner), code("invalid_platform", 400));
    assert.equal(h.tasks.list(h.project.id).length, 0, "no thread was created");
  } finally {
    h.cleanup();
  }
  const bare = harness({ noDesign: true });
  try {
    await assert.rejects(bare.tasks.launch(bare.project.id, "design", { text: "x", design: { frameIds: [HOME.id] } }, owner), (e: HttpError) => e.code === "no_design");
    // New frames need no canvas to be read: the thread itself draws them.
    const task = await bare.tasks.launch(bare.project.id, "design", { text: "A login screen" }, owner);
    assert.equal(task.kind, "design");
  } finally {
    bare.cleanup();
  }
});

test("a design thread's turn end captures nothing and settles to answered, which reads Designed", async () => {
  const h = harness({ connected: false });
  try {
    const task = await h.tasks.launch(h.project.id, "design", { text: "A habit tracker" }, owner);
    h.core.store.updateTask(task.id, { state: "working" });
    await h.tasks.turnEnded(task.id);
    const done = h.tasks.get(task.id);
    assert.equal(done.state, "answered");
    assert.deepEqual(h.requests, [], "no capture was asked for");
    assert.equal(done.iterations.length, 0);
    assert.equal(done.station?.text, "Designed");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- build

test("build validation: frames required, at most 24, each on the canvas, screens only, a known scope", async () => {
  const many = Array.from({ length: 25 }, (_, i) => frame(`frm_many${String(i).padStart(5, "0")}`, `Screen ${i}`));
  const h = harness({ frames: [HOME, HABIT, KIT, ...many] });
  try {
    const code = (c: string, status?: number) => (e: HttpError) => e.code === c && (status === undefined || e.status === status);
    await assert.rejects(h.tasks.launch(h.project.id, "build", {}, owner), code("frames_required", 400));
    await assert.rejects(h.tasks.launch(h.project.id, "build", { design: { frameIds: [] } }, owner), code("frames_required", 400));
    await assert.rejects(h.tasks.launch(h.project.id, "build", { design: { frameIds: many.map((f) => f.id) } }, owner), code("too_many_frames", 400));
    await assert.rejects(h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id, "frm_gone00001"] } }, owner), code("unknown_frame", 404));
    await assert.rejects(h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id, KIT.id] } }, owner), code("not_a_screen", 400));
    await assert.rejects(h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id], scope: "everything" as never } }, owner), code("invalid_scope", 400));
    assert.equal(h.tasks.list(h.project.id).length, 0, "no thread was created");
    assert.deepEqual(h.marked, []);
    // 24 is fine, and the same frame twice counts once.
    const ok = await h.tasks.launch(h.project.id, "build", { design: { frameIds: [...many.slice(0, 24).map((f) => f.id), many[0].id] } }, owner);
    assert.equal(h.tasks.launcher.jobArgs(ok.id).design?.frameIds.length, 24);
  } finally {
    h.cleanup();
  }
  const bare = harness({ noDesign: true });
  try {
    await assert.rejects(bare.tasks.launch(bare.project.id, "build", { design: { frameIds: [HOME.id] } }, owner), (e: HttpError) => e.code === "no_design");
  } finally {
    bare.cleanup();
  }
});

test("a build forks like a change, marks its frames built, prewarms their app and sends the canvas renders", async () => {
  const h = harness();
  try {
    const dir = mkdtempSync(join(tmpdir(), "vibeboard-att-"));
    const png = join(dir, "att_1.png");
    writeFileSync(png, "png");
    Object.assign(h.ctx.services.comments, { attachmentPath: () => png });
    const task = await h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id, HABIT.id, SETTINGS.id], scope: "full", notes: "Use SQLite" }, attachmentIds: ["att_1"] }, owner);
    assert.equal(task.kind, "build");
    assert.equal(task.mode, "worktree");
    assert.ok(task.branch, "its own branch");
    assert.equal(task.title, "Build: Home, Habit +1");
    assert.equal(launched(h).workspace.type, "worktree");
    assert.equal(h.marked.length, 1);
    assert.deepEqual(h.marked[0].frameIds, [HOME.id, HABIT.id, SETTINGS.id]);
    assert.equal(h.marked[0].projectId, h.project.id);
    assert.deepEqual({ ...h.marked[0].build, at: "" }, { taskId: task.id, taskNumber: task.number, scope: "full", at: "" });
    assert.deepEqual(h.prewarms.map((p) => p.app), ["web"], "the web app the frames build into, once");
    assert.deepEqual(launched(h).attachments.map((a) => a.path), [png]);
    assert.deepEqual(h.tasks.launcher.jobArgs(task.id).design?.screenIds, ["home", "habit", "settings"]);
  } finally {
    h.cleanup();
  }
});

test("a build's prompt has each frame's screen id, app, navigation, specs and HTML, and the scope", async () => {
  const h = harness();
  try {
    await h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id, HABIT.id], scope: "full", notes: "Use SQLite" } }, owner);
    const prompt = launched(h).prompt;
    assert.match(prompt, /with everything behind them: the screens, the API, the database/);
    assert.match(prompt, /Notes from Owner:\nUse SQLite/);
    assert.match(prompt, /Frames \(2\)/);
    assert.match(prompt, /## Home — screen `home`\nFrame frm_home0001 · web · Mobile \(web\) \(412×839\) · route \/ · first screen of the flow/);
    assert.match(prompt, /App: Web \(web, playwright flows in e2e\/\)/);
    assert.match(prompt, /Screen notes: Today's habits, done ones last\./);
    assert.match(prompt, /- Habit row → Habit \(@habit\) \(push\)/);
    assert.match(prompt, /- Habit list \[component HabitRow\]: list\. Shows: habits\[\] from the database: name, streak\./);
    assert.match(prompt, /<div data-id="frm_home0001" style="width: 412px"><h1>Home screen<\/h1><\/div>/);
    assert.match(prompt, /screens \["home", "habit"\]/);
    assert.match(prompt, /Backend: from the data-data/);
    assert.doesNotMatch(prompt, /HTML cut here/);
    assert.doesNotMatch(prompt, /\{\{|\}\}/, "every tag rendered");
  } finally {
    h.cleanup();
  }
});

test("a build's UI scope says no backend, and a frame with no app of its platform is reported", async () => {
  const phone = frame("frm_phone0001", "Today", { platform: "ios", device: "iphone-16-pro", width: 402, height: 874 });
  const h = harness({ frames: [HOME, phone] });
  try {
    await h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id, phone.id] } }, owner);
    const prompt = launched(h).prompt;
    assert.match(prompt, /the screens only, with sample data in the code and no backend changes/);
    assert.match(prompt, /No backend: put the sample data/);
    assert.match(prompt, /## Today — screen `today`[\s\S]*App: none of the project's apps runs on ios: see step 6/);
    assert.doesNotMatch(prompt, /Notes from/, "no notes, no notes block");
  } finally {
    h.cleanup();
  }
});

test("a frame's HTML is cut at 40000 characters, and the prompt says where to read the rest", async () => {
  const long = `<div data-id="frm_home0001">${"<p>Habit</p>".repeat(6000)}</div>`;
  const h = harness({ html: { [HOME.id]: long } });
  try {
    await h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id] } }, owner);
    const prompt = launched(h).prompt;
    assert.match(prompt, /\(HTML cut here: read the rest with design_read_frame\.\)/);
    const block = /````html\n([\s\S]*?)\n````/.exec(prompt)?.[1] ?? "";
    assert.ok(block.length <= MAX_BUILD_HTML && block.length > MAX_BUILD_HTML - 2000, `cut near the cap (${block.length})`);
    assert.ok(block.endsWith("</p>"), "cut at a tag end");
  } finally {
    h.cleanup();
  }
  assert.deepEqual(capHtml("<p>x</p>"), { html: "<p>x</p>", truncated: false });
  assert.equal(capHtml("x".repeat(50_000)).html.length, MAX_BUILD_HTML, "no tag end near the cap: a plain cut");
});

test("a build's turn-end capture asks for the frames' screens, and runs the flows its agent added for new ones", async () => {
  const h = harness({ connected: false });
  try {
    const task = await h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id, HABIT.id] } }, owner);
    const wt = h.worktree();
    h.core.store.updateTask(task.id, { state: "working", worktreePath: wt });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.requests[0].flowIds, ["e2e/home.spec.ts"], "the flow that reaches home; the changed app's other flows wait for Check other screens");
    assert.deepEqual(h.requests[0].stopAtScreens, ["home", "habit"]);
    // Another build whose agent registered a flow for the new screen (add_flow): that flow is captured too.
    const next = await h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id, HABIT.id] } }, owner);
    const wt2 = h.worktree();
    writeFileSync(join(wt2, "e2e/habit.spec.ts"), "// habit\n");
    const flows = h.ctx.services.board.flows(h.project.id);
    Object.assign(h.ctx.services.board, { flows: () => [...flows, { id: "e2e/habit.spec.ts", path: "e2e/habit.spec.ts", app: "web", name: "Habit", screenIds: ["habit"], watch: [], quarantined: false, proposedBy: next.id }] });
    h.core.store.updateTask(next.id, { state: "working", worktreePath: wt2 });
    await h.tasks.turnEnded(next.id);
    assert.equal(h.requests.length, 2);
    assert.deepEqual(h.requests[1].flowIds, ["e2e/home.spec.ts", "e2e/habit.spec.ts"]);
    assert.deepEqual(h.requests[1].stopAtScreens, ["home", "habit"]);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- HTTP, MCP prompts, previews

test("HTTP accepts design and build with a checked design body", async () => {
  const h = harness();
  try {
    const routes = new Map<string, (rc: RequestCtx) => unknown>();
    const router = new Proxy({}, { get: (_t, verb: string) => (path: string, handler: (rc: RequestCtx) => unknown) => routes.set(`${verb.toUpperCase()} ${path}`, handler) }) as unknown as Router;
    registerTaskRoutes(router, h.tasks, h.core.prompts);
    const post = routes.get("POST /api/p/:project/tasks") as (rc: RequestCtx) => Promise<{ id: string; kind: string; title: string }>;
    const rc = (body: unknown) => ({ project: () => h.project, body: async () => body, viewer: { role: "owner", name: "Owner" }, params: {}, query: new URLSearchParams() }) as unknown as RequestCtx;
    const design = await post(rc({ kind: "design", text: "A profile", design: { platform: "android", device: null } }));
    assert.equal(design.kind, "design");
    assert.deepEqual(h.tasks.launcher.jobArgs(design.id).design, { frameIds: [], platform: "android", device: null });
    const build = await post(rc({ kind: "build", design: { frameIds: [HOME.id], scope: "ui", notes: "Keep it small" } }));
    assert.equal(build.title, "Build: Home");
    assert.equal(h.tasks.launcher.jobArgs(build.id).design?.notes, "Keep it small");
    const bad = (body: unknown) => assert.rejects(post(rc(body)), (e: HttpError) => e.status === 400);
    await bad({ kind: "design", text: "x", design: { platform: "watch" } });
    await bad({ kind: "design", text: "x", design: "frm_home0001" });
    await bad({ kind: "build", design: { frameIds: [HOME.id], scope: "all" } });
    await bad({ kind: "build", design: { frameIds: "frm_home0001" } });
    await bad({ kind: "build", design: { frameIds: [HOME.id], notes: 3 } });
  } finally {
    h.cleanup();
  }
});

test("the Prompts editor previews design and build from the canvas, and documents what they use", async () => {
  const h = harness();
  Object.assign(h.ctx.services.comments, { list: () => [] });
  try {
    const design = h.core.prompts.render("design", await h.core.vars.previewVars("design", h.project.id, null, 1), h.project.id);
    assert.match(design, /Already on the canvas[\s\S]*Home/);
    const build = h.core.prompts.render("build", await h.core.vars.previewVars("build", h.project.id, null, 1), h.project.id);
    assert.match(build, /## Home — screen `home`/);
    assert.doesNotMatch(build, /Buttons/, "component frames are not built");
    for (const name of ["design", "build"] as const) assert.ok(PROMPT_META[name].variables.some((v) => v.name === "design.frames"));
  } finally {
    h.cleanup();
  }
  const bare = harness({ noDesign: true });
  Object.assign(bare.ctx.services.comments, { list: () => [] });
  try {
    // No canvas: the previews still render.
    assert.ok(bare.core.prompts.render("build", await bare.core.vars.previewVars("build", bare.project.id, null, 1), bare.project.id).length > 0);
    assert.ok(bare.core.prompts.render("design", await bare.core.vars.previewVars("design", bare.project.id, null, 1), bare.project.id).length > 0);
  } finally {
    bare.cleanup();
  }
});

test("a build whose frames were all deleted before it went out fails to render instead of building nothing", async () => {
  const frames = [HOME];
  const h = harness({ connected: false, frames });
  try {
    const task = await h.tasks.launch(h.project.id, "build", { design: { frameIds: [HOME.id] } }, owner);
    frames.length = 0;
    assert.throws(() => h.core.vars.buildVars(h.project, h.core.row(task.id), { author: "Owner", design: h.tasks.launcher.jobArgs(task.id).design ?? { frameIds: [] }, context: { blocks: [], screenIds: [], flowIds: [], images: [] } }), (e: HttpError) => e.code === "frames_gone");
  } finally {
    h.cleanup();
  }
});
