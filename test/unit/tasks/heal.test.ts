import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Author } from "../../../src/shared/types.ts";
import type { TaskCore } from "../../../src/tasks/core.ts";
import { Healer, isFailing } from "../../../src/tasks/heal.ts";
import type { Launcher } from "../../../src/tasks/launch.ts";
import type { TaskRow } from "../../../src/tasks/store.ts";
import { renderTemplate } from "../../../src/tasks/template.ts";

const owner: Author = { kind: "owner", name: "Owner" };
const HEAL = readFileSync(new URL("../../../src/tasks/prompts/heal.md", import.meta.url), "utf8");

function row(patch: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "tsk_1",
    projectId: "prj_1",
    number: 7,
    kind: "ask",
    flowId: null,
    title: "Make the sign-up button blue",
    threadId: "thr_1",
    mode: "worktree",
    forkRef: "main",
    forkSha: "abc123",
    targetBranch: "main",
    branch: "vibeboard/7-blue",
    worktreePath: "/tmp/wt",
    setupAt: null,
    runtimeMode: null,
    state: "failed",
    error: "Build failed: Cannot find module './Button'",
    model: null,
    appliedIteration: null,
    appliedCommit: null,
    pr: null,
    launchKey: "k",
    createdAt: "2026-10-27T00:00:00.000Z",
    updatedAt: "2026-10-27T00:00:00.000Z",
    ...patch,
  };
}

/** Just enough of TaskCore for the Healer: rows and kv in memory, every outward call recorded. */
function fakeCore(initial: TaskRow, settings = { autoHeal: true, maxHealAttempts: 2 }) {
  const rows = new Map([[initial.id, { ...initial }]]);
  const kv = new Map<string, unknown>();
  const sent: { text: string; key: string }[] = [];
  const notes: string[] = [];
  const notified: string[] = [];
  const relaunched: string[] = [];
  const core = {
    services: {
      settings: { get: () => ({ t3: settings }) },
      runner: { runs: () => [{ status: "failed", error: "Element not found: Sign up", failure: { flowId: "signup", step: "tapOn: Sign up" }, logTail: ["line 1", "line 2"] }] },
    },
    ctx: { log: { info() {}, warn() {}, debug() {}, error() {} } },
    store: {
      task: (id: string) => rows.get(id) ?? null,
      kvGet: (k: string, d: unknown) => (kv.has(k) ? kv.get(k) : d),
      kvSet: (k: string, v: unknown) => void kv.set(k, v),
      kvDelete: (k: string) => void kv.delete(k),
      kvList: (prefix: string) => [...kv].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    },
    row: (id: string) => rows.get(id)!,
    held: (id: string) => kv.has(`task-held:${id}`),
    project: () => ({ id: "prj_1", name: "Demo" }),
    thread: (id: string | null) => (id ? { lastError: null, latestMessage: { role: "assistant", text: "I changed Button.tsx." } } : null),
    emit() {},
    update(id: string, patch: Partial<TaskRow>) {
      Object.assign(rows.get(id)!, patch);
    },
    task: (id: string) => rows.get(id),
    notify: (_r: TaskRow, _k: string, title: string) => void notified.push(title),
    noteOnComments: (_r: TaskRow, text: string) => void notes.push(text),
    async sendToThread(_r: TaskRow, text: string, opts: { key: string }) {
      sent.push({ text, key: opts.key });
    },
    prompts: { render: (_name: string, vars: Parameters<typeof renderTemplate>[1]) => renderTemplate(HEAL, vars) },
    vars: {
      healVars: (_p: unknown, task: { id: string; number: number; title: string }, input: Record<string, unknown>) => ({
        task: { ...task },
        vibeboard: { cli: "vibeboard capture" },
        memory: [],
        ...input,
        maxAttempts: input.maxAttempts || "",
      }),
    },
  } as unknown as TaskCore;
  const launcher = { relaunch: async (id: string) => void relaunched.push(id) } as unknown as Launcher;
  const healer = new Healer(core, launcher);
  return { core, healer, rows, kv, sent, notes, notified, relaunched, get: () => rows.get(initial.id)! };
}

test("a failed task schedules a heal, and the heal sends the error, the log and the last message to its thread", async () => {
  const f = fakeCore(row());
  f.healer.onFailed(f.get());
  const info = f.healer.info(f.get())!;
  assert.equal(info.attempts, 0);
  assert.equal(info.auto, true);
  assert.ok(info.nextAt && new Date(info.nextAt).getTime() > Date.now(), "a back-off before the first heal");
  f.healer.stop();

  await f.healer.heal("tsk_1", { request: "  check the import path  " }, owner);
  assert.equal(f.sent.length, 1);
  const { text, key } = f.sent[0];
  assert.equal(key, "heal-tsk_1-1");
  assert.match(text, /self-heal attempt 1:/);
  assert.match(text, /What failed: Build failed: Cannot find module '\.\/Button'/);
  assert.match(text, /Failing step in signup: tapOn: Sign up/);
  assert.match(text, /```\nline 1\nline 2\n```/);
  assert.match(text, /Your last message before it stopped:\nI changed Button\.tsx\./);
  assert.match(text, /From the owner: check the import path/);
  assert.equal(f.get().state, "working");
  assert.equal(f.get().error, null);
  assert.equal(f.healer.info(f.get())!.attempts, 1);
  assert.equal(f.notes.length, 1);
});

test("automatic heals stop at the limit; healing by hand goes past it", async () => {
  const f = fakeCore(row(), { autoHeal: true, maxHealAttempts: 1 });
  f.kv.set("heal:tsk_1", { attempts: 1, auto: true, nextAt: null, lastAt: null, reason: "x" });
  f.healer.onFailed(f.get());
  assert.equal(f.healer.info(f.get())!.nextAt, null, "nothing scheduled past the limit");
  assert.deepEqual(f.notified, ["Task #7 could not heal itself"]);

  await f.healer.heal("tsk_1", {}, owner);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].key, "heal-tsk_1-2");
  assert.doesNotMatch(f.sent[0].text, /attempt 2 of/, "a heal by hand has no limit to report");
});

test("never heals what an agent cannot fix", async () => {
  for (const patch of [{ error: "Cancelled by the owner" }, { error: "Not captured: the flow needs a sign-in" }, { threadId: null, forkSha: null }]) {
    const f = fakeCore(row(patch));
    f.healer.onFailed(f.get());
    assert.equal(f.healer.info(f.get())?.nextAt ?? null, null, JSON.stringify(patch));
    assert.equal(f.healer.info(f.get())?.auto, false, JSON.stringify(patch));
  }
  const f = fakeCore(row({ error: "Not captured: the flow needs a sign-in" }));
  await assert.rejects(f.healer.heal("tsk_1", {}, owner), /cannot heal itself: it waits for a sign-in/);
});

test("automatic healing off (in settings, or after a Stop) schedules nothing", () => {
  const off = fakeCore(row(), { autoHeal: false, maxHealAttempts: 2 });
  off.healer.onFailed(off.get());
  assert.equal(off.healer.info(off.get())!.nextAt, null);

  const stopped = fakeCore(row());
  stopped.healer.disableAuto("tsk_1");
  stopped.healer.onFailed(stopped.get());
  assert.equal(stopped.healer.info(stopped.get())!.nextAt, null);
  assert.equal(stopped.healer.info(stopped.get())!.auto, false);
});

test("a launch T3 refused is relaunched, without the model it refused", async () => {
  const f = fakeCore(row({ threadId: null, model: { instanceId: "codex", model: "gpt-x" } as TaskRow["model"], error: "T3 refused the launch: model gpt-x is not enabled" }));
  await f.healer.heal("tsk_1", {}, owner);
  assert.deepEqual(f.relaunched, ["tsk_1"]);
  assert.equal(f.get().model, null);
  assert.equal(f.sent.length, 0);
});

test("only failures are healed", async () => {
  assert.equal(isFailing(row()), true);
  assert.equal(isFailing(row({ state: "review", error: "T3 reported an error" })), true);
  assert.equal(isFailing(row({ state: "review", error: null })), false);
  assert.equal(isFailing(row({ state: "working", error: "x" })), false);
  assert.equal(isFailing(row({ state: "applied", error: "x" })), false);
  const f = fakeCore(row({ state: "review", error: null }));
  await assert.rejects(f.healer.heal("tsk_1", {}, owner), /there is no failure to heal/);
});

test("a task stashed from its page (held) is never healed", async () => {
  const f = fakeCore(row());
  f.kv.set("task-held:tsk_1", true);
  f.healer.onFailed(f.get());
  assert.equal(f.healer.info(f.get())!.nextAt, null, "no automatic heal while held");
  await assert.rejects(f.healer.heal("tsk_1", {}, owner), /is stashed: unstash it/);
  assert.equal(f.sent.length, 0);
});
