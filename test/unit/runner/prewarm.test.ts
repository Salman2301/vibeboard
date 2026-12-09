// Prewarm: a warm slot synced to the fork's commit (a warm-up: the latest main), installed once, the dev server
// started on it and the local stack brought up; without a runner it never touches a device table; it yields its slot
// to a capture; GET /warm reports readiness.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Services } from "../../../src/core/context.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import { Prewarmer } from "../../../src/runner/prewarm.ts";
import { realProcesses, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { WarmCheckouts, warmSlots } from "../../../src/runner/warm.ts";
import { WorktreeSetup } from "../../../src/runner/worktree.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { onAbort } from "../../helpers/abort.ts";

const CONFIG = {
  version: 1,
  worktree: { install: "true" },
  services: { web: { start: "serve", port: { fixed: 5173 }, ready: { http: "/" } } },
  apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" } },
} as unknown as VibeBoardConfig;

function harness(opts: { localEnv?: boolean; hang?: boolean; procs?: ProcessAdapter; config?: VibeBoardConfig; flows?: unknown[] } = {}) {
  const repo = createTempRepo({ "README.md": "# demo\n", "package.json": "{}\n" });
  const sha = repo.git("rev-parse", "HEAD");
  const calls = { ensure: [] as string[], stop: [] as string[], started: [] as string[], released: 0, tableCalls: 0 };
  const servers: { checkout: string; name: string; port: number; state: "up" }[] = [];
  const devServers = {
    ensure: async (input: { checkout: string; name: string; signal?: AbortSignal }) => {
      calls.ensure.push(`${input.name}@${input.checkout}`);
      if (opts.hang) await new Promise<void>((_, reject) => onAbort(input.signal, () => reject(new Error("aborted"))));
      servers.push({ checkout: input.checkout, name: input.name, port: 5173, state: "up" });
      return { id: "dev_1", name: input.name, port: 5173, url: "http://127.0.0.1:5173", pid: 1, release: () => void calls.released++ };
    },
    stopCheckout: async (path: string) => void calls.stop.push(path),
    list: () => servers,
  };
  const tables = {
    rows: () => {
      calls.tableCalls++;
      return [{ platform: "web" }, { platform: "web" }];
    },
  };
  const localEnv = {
    status: async () => ({ useForCaptures: true, plan: { compose: ["compose.yaml"], up: "docker compose up -d" }, services: [], running: null }),
    start: async (_id: string, action: string) => void calls.started.push(action),
    idle: async () => undefined,
    summary: () => ({}),
    captureEnv: () => ({}),
  };
  const ctx = createTestCtx({
    projects: { get: () => ({ id: "prj_1", slug: "demo", root: repo.root, baseBranch: "main" }), config: () => opts.config ?? CONFIG } as unknown as Services["projects"],
    ...(opts.flows ? { board: { flows: () => opts.flows } as unknown as Services["board"] } : {}),
    settings: { get: () => ({ t3: { captureOnTurnEnd: true } }) } as unknown as Services["settings"],
    ...(opts.localEnv === false ? {} : { localEnv: localEnv as unknown as Services["localEnv"] }),
  });
  const warm = new WarmCheckouts(ctx.home, opts.procs ?? realProcesses);
  const worktree = new WorktreeSetup(ctx.db, realProcesses);
  const prewarmer = new Prewarmer({ ctx, warm, worktree, devServers: devServers as never, tables: tables as never, onChange: () => undefined });
  return { repo, sha, calls, ctx, warm, prewarmer, cleanup: () => (ctx.cleanup(), repo.cleanup()) };
}

test("warm slots default to the number of web tables", () => {
  assert.equal(warmSlots({ worktree: {} }, 2), 2);
  assert.equal(warmSlots({}, 0), 1);
  assert.equal(warmSlots({ worktree: { warm: 3 } }, 2), 3);
  assert.equal(warmSlots({ worktree: { warm: false } }, 2), 0);
});

test("a prewarm syncs the fork, installs, starts the dev server and the local stack, then shows the slot ready", async () => {
  const h = harness();
  try {
    assert.equal(h.prewarmer.status("prj_1").slots.length, 2, "two web tables, two slots");
    assert.equal(h.prewarmer.status("prj_1").slots.every((s) => !s.ready), true);
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: h.sha, app: "web" });
    const slot = h.prewarmer.status("prj_1").slots[0];
    assert.equal(slot.sha, h.sha);
    assert.notEqual(slot.installKey, null, "installed once");
    assert.deepEqual(slot.devServers, [{ name: "web", port: 5173, state: "up" }]);
    assert.equal(slot.busy, false);
    assert.equal(slot.ready, true);
    assert.deepEqual(h.calls.ensure, [`web@${slot.path}`]);
    assert.deepEqual(h.calls.started, ["up"], "the local stack was down and used for captures");
    assert.equal(h.calls.released, 1, "the dev server's hold is let go; it stays up for the capture");
    assert.equal(h.prewarmer.status("prj_1").slots[1].ready, false);
    // Again for the same fork: the fingerprint is unchanged, so nothing stops for an install.
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: h.sha, app: "web" });
    assert.deepEqual(h.calls.stop, []);
  } finally {
    h.cleanup();
  }
});

test("two threads warm two slots, not the same one", async () => {
  const h = harness({ localEnv: false });
  try {
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: h.sha });
    h.repo.write("README.md", "# two\n");
    h.repo.git("commit", "-qam", "two");
    const second = h.repo.git("rev-parse", "HEAD");
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: second });
    const slots = h.prewarmer.status("prj_1").slots;
    assert.deepEqual(slots.map((s) => s.sha), [h.sha, second]);
  } finally {
    h.cleanup();
  }
});

test("a prewarm never leases a table and does nothing without an install or with captures off", async () => {
  const h = harness();
  try {
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: h.sha });
    assert.equal(Object.keys(h.ctx.services).includes("runner"), false, "it has no runner service to lease a table from");
    Object.assign(h.ctx.services, { settings: { get: () => ({ t3: { captureOnTurnEnd: false } }) } });
    const before = h.calls.ensure.length;
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: h.sha, app: "web" });
    assert.equal(h.calls.ensure.length, before, "captures are off: nothing to warm for");
  } finally {
    h.cleanup();
  }
});

test("a capture takes the slot from a prewarm that is still starting its dev server", async () => {
  const h = harness({ localEnv: false, hang: true });
  try {
    // One slot only, so the capture has nowhere else to go.
    const one = { ...CONFIG, worktree: { install: "true", warm: 1 } };
    Object.assign(h.ctx.services.projects, { config: () => one });
    const prewarm = h.prewarmer.prewarm({ projectId: "prj_1", sha: h.sha, app: "web" });
    for (let i = 0; i < 100 && h.calls.ensure.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.calls.ensure.length, 1, "the prewarm reached its dev server");
    assert.equal(h.prewarmer.status("prj_1").slots[0].busy, true);
    assert.equal(h.prewarmer.status("prj_1").slots[0].ready, false);
    assert.equal(h.prewarmer.status("prj_1").slots[0].step, "Starting web");
    const lease = await h.warm.acquire({ projectId: "prj_1", mainRoot: h.repo.root, source: h.repo.root, slots: 1, log: () => undefined, waitMs: 20_000 });
    assert.ok(lease, "the capture got the slot");
    await prewarm;
    assert.equal(h.prewarmer.status("prj_1").slots[0].busy, true, "held by the capture now");
    lease.release();
  } finally {
    h.cleanup();
  }
});

test("a capture prefers the slot its thread was warmed on", async () => {
  const h = harness({ localEnv: false });
  try {
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: h.sha });
    h.repo.write("README.md", "# two\n");
    h.repo.git("commit", "-qam", "two");
    const second = h.repo.git("rev-parse", "HEAD");
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: second });
    const lease = await h.warm.acquire({ projectId: "prj_1", mainRoot: h.repo.root, source: h.repo.root, prefer: second, slots: 2, log: () => undefined });
    assert.ok(lease?.path.endsWith("/warm/1"));
    lease?.release();
  } finally {
    h.cleanup();
  }
});

test("a warm-up without a sha syncs a slot to the latest main, not to the main checkout's working tree", async () => {
  const h = harness({ localEnv: false });
  try {
    // The owner's uncommitted edit stays theirs: the warm-up takes the base branch's commit.
    h.repo.write("README.md", "# dirty\n");
    await h.prewarmer.prewarm({ projectId: "prj_1" });
    const status = h.prewarmer.status("prj_1");
    const slot = status.slots.find((s) => s.sha)!;
    assert.equal(slot.sha, h.sha);
    assert.equal(slot.ref, "main");
    assert.equal(slot.ready, true);
    assert.equal(readFileSync(join(slot.path, "README.md"), "utf8"), "# demo\n");
    assert.deepEqual(status.base, { branch: "main", sha: h.sha, source: "local", note: "no remote to fetch from: using local main" });
    assert.equal(status.error, null);
    assert.equal(h.repo.git("status", "--porcelain"), "M README.md", "the owner's tree is untouched");
    // Warm on send with a fork at main's tip: the slot is already there, so it stays main (and its devices stay).
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: h.sha, app: "web" });
    assert.equal(h.prewarmer.status("prj_1").slots.find((s) => s.path === slot.path)?.ref, "main");
    // A fork elsewhere is synced to, and says so.
    h.repo.git("commit", "-qm", "fork", "--allow-empty");
    const fork = h.repo.git("rev-parse", "HEAD");
    await h.prewarmer.prewarm({ projectId: "prj_1", sha: fork, app: "web" });
    assert.ok(h.prewarmer.status("prj_1").slots.some((s) => s.ref === "thread fork" && s.sha === fork));
  } finally {
    h.cleanup();
  }
});

test("a warm-up whose base branch exists nowhere fails with the reason", async () => {
  const h = harness({ localEnv: false });
  try {
    Object.assign(h.ctx.services.projects, { get: () => ({ id: "prj_1", slug: "demo", root: h.repo.root, baseBranch: "trunk" }) });
    await h.prewarmer.prewarm({ projectId: "prj_1" });
    const status = h.prewarmer.status("prj_1");
    assert.match(status.error ?? "", /No branch trunk to warm at/);
    assert.equal(status.slots.every((s) => !s.busy && !s.step), true, "the slot is let go");
  } finally {
    h.cleanup();
  }
});

test("a capture that takes the slot while the warm-up fetches main stops it: no error, no base blamed on the remote", async () => {
  // The fetch hangs until the warm-up is asked to let go (its signal aborts the git process).
  let fetching = false;
  const procs: ProcessAdapter = {
    ...realProcesses,
    exec: (file, args, opts = {}) => {
      if (file !== "git" || args[0] !== "fetch") return realProcesses.exec(file, args, opts);
      fetching = true;
      return new Promise((resolve) => onAbort(opts.signal, () => resolve({ code: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: false, error: null })));
    },
  };
  const h = harness({ localEnv: false, procs });
  try {
    const one = { ...CONFIG, worktree: { install: "true", warm: 1 } };
    Object.assign(h.ctx.services.projects, { config: () => one });
    h.repo.git("remote", "add", "origin", join(h.repo.root, "no-such-remote"));
    const prewarm = h.prewarmer.prewarm({ projectId: "prj_1" });
    for (let i = 0; i < 100 && !fetching; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fetching, "the warm-up is fetching main");
    const lease = await h.warm.acquire({ projectId: "prj_1", mainRoot: h.repo.root, source: h.repo.root, slots: 1, log: () => undefined, waitMs: 20_000 });
    assert.ok(lease, "the capture got the slot");
    await prewarm;
    const status = h.prewarmer.status("prj_1");
    assert.equal(status.error, null, "a stop, not a failure");
    assert.equal(status.base, null, "the remote is not blamed for a fetch the stop killed");
    lease.release();
  } finally {
    h.cleanup();
  }
});

test("P9: a warm-up starts the dev servers of the first web app with a warm screen, not of the first web app", async () => {
  const config = {
    ...CONFIG,
    services: { desk: { start: "serve desk", port: { fixed: 5174 }, ready: { http: "/" } }, site: { start: "serve site", port: { fixed: 5175 }, ready: { http: "/" } } },
    apps: {
      desktop: { title: "Desktop", platform: "web", runner: "playwright", flowsDir: "desk-e2e", baseUrl: "{{services.desk.url}}" },
      site: { title: "Site", platform: "web", runner: "playwright", flowsDir: "e2e", baseUrl: "{{services.site.url}}" },
    },
  } as unknown as VibeBoardConfig;
  const flows = [{ id: "e2e/home.spec.ts", app: "site", name: "Home", order: 0, screenIds: ["home"], roles: [], targetScreen: null, removedAt: null, proposedBy: null, quarantined: false }];
  const h = harness({ localEnv: false, config, flows });
  try {
    await h.prewarmer.prewarm({ projectId: "prj_1" });
    const slot = h.prewarmer.status("prj_1").slots.find((s) => s.sha)!;
    // Site's servers (the first service may come along as the base service, as for any run of Site).
    assert.equal(h.calls.ensure[0], `site@${slot.path}`, "Desktop has no warm screen: the warm-up is for Site");
  } finally {
    h.cleanup();
  }
});
