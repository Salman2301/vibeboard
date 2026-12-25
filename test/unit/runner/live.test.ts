// The live page of a web app: its dev server started on the thread's checkout, the shot's path on it, the use released.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import type { Project } from "../../../src/shared/types.ts";
import { liveUrlAt } from "../../../src/runner/live.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const CONFIG = {
  version: 1,
  services: { web: { start: "serve", port: { fixed: 5173 }, ready: { http: "/" } } },
  apps: {
    web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" },
    mobile: { title: "Mobile", platform: "ios", runner: "maestro", flowsDir: "maestro" },
  },
} as unknown as VibeBoardConfig;

const project = { id: "prj_1", slug: "demo", root: "/repo" } as Project;

function harness() {
  const calls = { ensure: [] as string[], released: 0 };
  const devServers = {
    ensure: async (input: { checkout: string; name: string }) => {
      calls.ensure.push(`${input.name}@${input.checkout}`);
      return { id: "dev_1", name: input.name, port: 5173, url: "http://127.0.0.1:5173", pid: 1, release: () => void calls.released++ };
    },
  };
  const ctx = createTestCtx();
  return { calls, ctx, deps: { ctx, devServers: devServers as never } };
}

test("the live URL is the shot's path on the dev server started at the thread's checkout", async () => {
  const h = harness();
  try {
    const out = await liveUrlAt(h.deps, { project, config: CONFIG, appKey: "web", checkout: "/stations/2", path: "/projects" });
    assert.deepEqual(out, { url: "http://127.0.0.1:5173/projects" });
    assert.deepEqual(h.calls.ensure, ["web@/stations/2"]);
    assert.equal(h.calls.released, 1, "the server stays up, the use is released");
  } finally {
    h.ctx.cleanup();
  }
});

test("a shot without a path opens the app's root", async () => {
  const h = harness();
  try {
    assert.equal((await liveUrlAt(h.deps, { project, config: CONFIG, appKey: "web", checkout: "/c", path: null })).url, "http://127.0.0.1:5173/");
  } finally {
    h.ctx.cleanup();
  }
});

test("mobile apps and unknown apps have no live page", async () => {
  const h = harness();
  try {
    await assert.rejects(liveUrlAt(h.deps, { project, config: CONFIG, appKey: "mobile", checkout: "/c", path: null }), { code: "live_unsupported" });
    await assert.rejects(liveUrlAt(h.deps, { project, config: CONFIG, appKey: "nope", checkout: "/c", path: null }), { code: "unknown_app" });
    assert.deepEqual(h.calls.ensure, [], "nothing is started for them");
  } finally {
    h.ctx.cleanup();
  }
});
