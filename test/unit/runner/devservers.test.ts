import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../../../src/core/db.ts";
import { DevServerManager, missingEnvVar, startFailureCause, type DevServerSpec } from "../../../src/runner/devservers.ts";
import { PortAllocator } from "../../../src/runner/ports.ts";
import type { ProcessAdapter } from "../../../src/runner/procs.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** A server process that never exits on its own; kill marks it dead. */
function fakeProcs(): ProcessAdapter {
  const dead = new Set<number>();
  return {
    exec: async () => ({ code: 1, signal: null, stdout: "", stderr: "", timedOut: false, error: null }),
    spawn: () => ({ pid: 4242, done: new Promise(() => {}) }),
    alive: (pid) => !dead.has(pid),
    killGroup: (pid) => void dead.add(pid),
    kill: (pid) => void dead.add(pid),
  };
}

function manager(answer: () => Response | Promise<Response>): { devServers: DevServerManager; done: () => void } {
  const home = mkdtempSync(join(tmpdir(), "vibeboard-devservers-"));
  const db = openDb(home);
  const devServers = new DevServerManager({
    db,
    home,
    procs: fakeProcs(),
    ports: new PortAllocator(db, async () => true),
    log: quiet,
    fetch: (async () => answer()) as typeof fetch,
  });
  devServers.readyPollMs = 5;
  return { devServers, done: () => (db.close(), rmSync(home, { recursive: true, force: true })) };
}

const spec = (ready: DevServerSpec["ready"]): DevServerSpec => ({ start: "true", port: { range: [4400, 4449] }, ready, kind: "service" });

function ensure(devServers: DevServerManager, s: DevServerSpec, log: string[] = []) {
  return devServers.ensure({ projectId: "prj_1", checkout: tmpdir(), mainRoot: tmpdir(), name: "worker", spec: s, vars: {}, log: (l) => log.push(l) });
}

test("a server that keeps answering 404 on its ready URL fails early with what the check saw", async () => {
  const { devServers, done } = manager(() => new Response("nope", { status: 404, statusText: "Not Found" }));
  devServers.wrongRouteGraceMs = 50;
  const log: string[] = [];
  try {
    const started = Date.now();
    await assert.rejects(ensure(devServers, spec({ url: "http://localhost:${port}/", timeoutSec: 240 }), log), (err: Error) => {
      const first = err.message.split("\n")[0];
      assert.match(first, /worker is up on port 4400, but its ready check keeps failing: GET http:\/\/localhost:4400\/ answered 404 Not Found/);
      assert.match(first, /ready url of worker in vibeboard\.config\.json/);
      return true;
    });
    assert.ok(Date.now() - started < 10_000, "does not wait out the 240 s timeout");
    // Logged once, not on every poll.
    assert.deepEqual(
      log.filter((l) => l.includes("not ready yet")),
      ["worker: not ready yet, GET http://localhost:4400/ answered 404 Not Found"],
    );
    assert.equal(devServers.list()[0]?.state, "failed");
  } finally {
    done();
  }
});

test("a 404 listed in ready.status counts as ready", async () => {
  const { devServers, done } = manager(() => new Response("", { status: 404 }));
  devServers.wrongRouteGraceMs = 0;
  try {
    const use = await ensure(devServers, spec({ url: "http://localhost:${port}/", status: [404] }));
    assert.equal(use.port, 4400);
    use.release();
  } finally {
    await devServers.stopAll();
    done();
  }
});

test("a server still booting (no answer, then 503) waits for the timeout and names the last answer", async () => {
  let calls = 0;
  const { devServers, done } = manager(() => {
    calls++;
    if (calls < 3) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    return new Response("", { status: 503, statusText: "Service Unavailable" });
  });
  devServers.wrongRouteGraceMs = 0;
  const log: string[] = [];
  try {
    await assert.rejects(ensure(devServers, spec({ url: "http://localhost:${port}/health", timeoutSec: 0.2 }), log), (err: Error) => {
      assert.match(err.message.split("\n")[0], /^worker was not ready after 0\.2 s on port 4400 \(last check: GET http:\/\/localhost:4400\/health answered 503 Service Unavailable\)\.$/);
      return true;
    });
    assert.deepEqual(
      log.filter((l) => l.includes("not ready yet")),
      ["worker: not ready yet, GET http://localhost:4400/health got no answer (ECONNREFUSED)", "worker: not ready yet, GET http://localhost:4400/health answered 503 Service Unavailable"],
    );
  } finally {
    done();
  }
});

test("a server that keeps answering 500 fails early, while 503 (booting) still waits", async () => {
  const { devServers, done } = manager(() => new Response("boom", { status: 500, statusText: "Internal Server Error" }));
  devServers.wrongRouteGraceMs = 50;
  try {
    await assert.rejects(ensure(devServers, spec({ url: "http://localhost:${port}/", timeoutSec: 30 })), (err: Error) => {
      assert.match(err.message.split("\n")[0], /^worker is up on port 4400, but it answers 500 \(a server error\) for \d+ s:/);
      return true;
    });
  } finally {
    done();
  }
});

test("a missing env var in the log is named, with where to set it", () => {
  assert.equal(missingEnvVar("Error: POSTGRES_URL environment variable is not set\n at x"), "POSTGRES_URL");
  assert.equal(missingEnvVar("Missing environment variable: STRIPE_SECRET_KEY"), "STRIPE_SECRET_KEY");
  assert.equal(missingEnvVar("process.env.AUTH_SECRET is undefined"), "AUTH_SECRET");
  assert.equal(missingEnvVar("Error: listen EADDRINUSE"), null);
  const cause = startFailureCause(" ⨯ Error: POSTGRES_URL environment variable is not set\n    at lib/db/drizzle.ts:9:9\n");
  assert.match(cause ?? "", /POSTGRES_URL environment variable is not set \(thrown at lib\/db\/drizzle\.ts:9\) \(the app needs POSTGRES_URL: start the local services on the Setup page/);
});

test("a server that answers 2xx is up", async () => {
  const { devServers, done } = manager(() => new Response("ok", { status: 200 }));
  try {
    const use = await ensure(devServers, spec({ url: "http://localhost:${port}/robots.txt" }));
    assert.equal(devServers.list()[0]?.state, "up");
    use.release();
  } finally {
    await devServers.stopAll();
    done();
  }
});

test("startFailureCause: the error line before the stack trace, with the fix for an ungenerated Prisma client", () => {
  // The tail of a Next.js dev server whose instrumentation hook imports @prisma/client after `npm ci` with ignore-scripts.
  const log = [
    "\u001b[?25h",
    "▲ Next.js 16.4.1 (Turbopack)",
    "✓ Ready in 207ms",
    '⚠ The "middleware" file convention is deprecated. Please use "proxy" instead.',
    "Error: An error occurred while loading instrumentation hook: Failed to load external module @prisma/client-2c3a: Error: Cannot find module '.prisma/client/default'",
    "Require stack:",
    "- /warm/0/node_modules/@prisma/client/default.js",
    "    at module evaluation (src/server/db.ts:1:1)",
    '> 1 | import { Prisma, PrismaClient } from "@prisma/client";',
    "    | ^",
    "\u001b[?25h",
  ].join("\n");
  const cause = startFailureCause(log) ?? "";
  assert.match(cause, /^Error: An error occurred while loading instrumentation hook: .*Cannot find module '\.prisma\/client\/default'/);
  assert.match(cause, /add `prisma generate` to worktree\.install/);
  // A package manager's epilogue is not the cause.
  assert.equal(startFailureCause("Error: listen EADDRINUSE: address already in use :::4330\n ELIFECYCLE  Command failed with exit code 1."), "Error: listen EADDRINUSE: address already in use :::4330");
  assert.equal(startFailureCause("\n\u001b[?25h\n"), null);
});

test("a server that exits before it is ready says why on the error's first line (what a run keeps)", async () => {
  const home = mkdtempSync(join(tmpdir(), "vibeboard-devservers-"));
  const db = openDb(home);
  const logDir = join(home, "projects", "prj_1", "devservers");
  mkdirSync(logDir, { recursive: true });
  // An earlier start's output stays in the appended log: it is not this start's cause.
  writeFileSync(join(logDir, "web-4400.log"), "Error: an older start failed\n");
  const procs: ProcessAdapter = {
    ...fakeProcs(),
    spawn: (_file, _args, opts) => {
      appendFileSync(opts.logFile, "> next dev\nError: Cannot find module 'next/dist/bin/next'\n npm error code 1\n");
      return { pid: 4242, done: Promise.resolve({ code: 1, signal: null }) };
    },
  };
  const devServers = new DevServerManager({ db, home, procs, ports: new PortAllocator(db, async () => true), log: quiet, fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  devServers.readyPollMs = 5;
  try {
    await assert.rejects(devServers.ensure({ projectId: "prj_1", checkout: tmpdir(), mainRoot: tmpdir(), name: "web", spec: spec({ url: "http://localhost:${port}/" }), vars: {} }), (err: Error) => {
      assert.equal(err.message.split("\n")[0], "web exited (code 1) before it was ready: Error: Cannot find module 'next/dist/bin/next'");
      return true;
    });
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a start command that is not found (exit 127) names the missing binary, hints at dependencies, and shows only this start's log", async () => {
  const home = mkdtempSync(join(tmpdir(), "vibeboard-devservers-"));
  const db = openDb(home);
  const logDir = join(home, "projects", "prj_1", "devservers");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "web-4400.log"), "older start: something else broke\n");
  const procs: ProcessAdapter = {
    ...fakeProcs(),
    spawn: (_file, _args, opts) => {
      appendFileSync(opts.logFile, "/bin/sh: ./node_modules/.bin/next: No such file or directory\n");
      return { pid: 4242, done: Promise.resolve({ code: 127, signal: null }) };
    },
  };
  const devServers = new DevServerManager({ db, home, procs, ports: new PortAllocator(db, async () => true), log: quiet, fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  devServers.readyPollMs = 5;
  try {
    await assert.rejects(devServers.ensure({ projectId: "prj_1", checkout: tmpdir(), mainRoot: tmpdir(), name: "web", spec: spec({ url: "http://localhost:${port}/" }), vars: {} }), (err: Error) => {
      const [first, ...rest] = err.message.split("\n");
      assert.equal(first, "web exited (code 127) before it was ready: /bin/sh: ./node_modules/.bin/next: No such file or directory (the start command was not found: are dependencies installed in this checkout?)");
      assert.doesNotMatch(rest.join("\n"), /older start/);
      return true;
    });
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("startFailureCause picks up a shell's command not found", () => {
  assert.equal(startFailureCause("> cross-env NODE_ENV=development node server.js\nsh: cross-env: command not found\n ELIFECYCLE  Command failed.\n"), "sh: cross-env: command not found");
});

test("a server that answers 401 (every route behind a sign-in) is up", async () => {
  const { devServers, done } = manager(() => new Response("", { status: 401, statusText: "Unauthorized" }));
  try {
    const use = await ensure(devServers, spec({ url: "http://localhost:${port}/", timeoutSec: 0.5 }));
    assert.equal(devServers.list()[0]?.state, "up");
    use.release();
  } finally {
    await devServers.stopAll();
    done();
  }
});

test("startFailureCause says where an uncaught error was thrown and that a dependency uses a removed Node.js API", () => {
  const log = [
    "> node server.js",
    "/app/node_modules/buffer-equal-constant-time/index.js:37",
    "var origSlowBufEqual = SlowBuffer.prototype.equal;",
    "                                  ^",
    "",
    "TypeError: Cannot read properties of undefined (reading 'prototype') at SlowBuffer",
    "    at Object.<anonymous> (/app/node_modules/buffer-equal-constant-time/index.js:37:35)",
    "    at Module._compile (node:internal/modules/cjs/loader:1554:14)",
  ].join("\n");
  const cause = startFailureCause(log) ?? "";
  assert.match(cause, /\(thrown at node_modules\/buffer-equal-constant-time\/index\.js:37\)/);
  assert.match(cause, /uses a Node\.js API that Node .* removed/);
  // Without the caret block, the first stack frame outside Node's internals.
  const frames = startFailureCause("Error: boom failed\n    at node:internal/x:1:1\n    at start (/srv/app/src/server/index.ts:12:5)\n") ?? "";
  assert.equal(frames, "Error: boom failed (thrown at src/server/index.ts:12)");
});
