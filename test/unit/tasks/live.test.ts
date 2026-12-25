// Watching a thread live: the checkout its code is in now, or why there is none.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Task } from "../../../src/shared/types.ts";
import { liveCheckout } from "../../../src/tasks/live.ts";

const dir = mkdtempSync(join(tmpdir(), "vb-live-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const task = (patch: Partial<Task> = {}): Task => ({ state: "working", mode: "worktree", worktreePath: dir, station: null, ...patch }) as Task;
const desk = (state: "attached" | "parked" | "waiting") => ({ phase: "working", text: "", since: null, table: null, queuePosition: null, warm: null, localEnv: "off", action: null, desk: { n: 2, state, step: null } }) as Task["station"];
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
};

test("a thread at its station is watched from that station's folder", () => {
  assert.deepEqual(liveCheckout(task({ station: desk("attached") }), "/repo"), { checkout: dir, label: "Station 2" });
});

test("a thread in a worktree of its own is watched from it", () => {
  assert.deepEqual(liveCheckout(task(), "/repo"), { checkout: dir, label: "its worktree" });
});

test("root threads and applied threads are watched from the main checkout", () => {
  assert.equal(liveCheckout(task({ mode: "root", worktreePath: null }), "/repo").checkout, "/repo");
  assert.equal(liveCheckout(task({ state: "applied", worktreePath: null }), "/repo").checkout, "/repo");
});

test("a parked, waiting, discarded or unset thread has nothing to watch", () => {
  assert.equal(code(() => liveCheckout(task({ station: desk("parked") }), "/repo")), "live_unavailable");
  assert.equal(code(() => liveCheckout(task({ station: desk("waiting") }), "/repo")), "live_unavailable");
  assert.equal(code(() => liveCheckout(task({ state: "discarded" }), "/repo")), "live_unavailable");
  assert.equal(code(() => liveCheckout(task({ worktreePath: null }), "/repo")), "live_unavailable");
  assert.equal(code(() => liveCheckout(task({ worktreePath: join(dir, "gone") }), "/repo")), "live_unavailable");
});

test("a parked thread says how to bring it back", () => {
  assert.throws(() => liveCheckout(task({ station: desk("parked") }), "/repo"), /Station 2 runs another thread\. Send it a message/);
});
