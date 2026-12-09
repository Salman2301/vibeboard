// One isolated, seeded vibeboard instance for vibeboard's own e2e flows (vibeboard.config.json services.web, and
// Playwright's webServer for `npm run test:e2e`). Plain Node, from this checkout:
//   node e2e/fixture/serve.mjs --port 4810 [--keep]
//
// 1. A fresh fixture folder <tmp>/vibeboard-e2e-<port>/ holding the daemon's home (VIBEBOARD_HOME, never
//    ~/.vibeboard) and the seeded app repo. Same path per port, so the board shows the same paths every run.
// 2. The web app, built once per change of web/ into node_modules/.cache/vibeboard-e2e/ (never web/dist: the main
//    checkout's web/dist may be what the owner's own daemon serves).
// 3. A daemon on a private port (0: the OS picks one) that seed.mjs fills through the owner API; then that daemon
//    stops and the same home is served on --port. So http://127.0.0.1:<port>/ (and /api/health, the ready check)
//    only answers once the board is fully seeded, with the settings applied from the start.
// 4. Stays in the foreground. SIGTERM / SIGINT / SIGHUP stop the daemon (and the dev servers it started), then the
//    fixture folder is removed (--keep leaves it, to look at). Exits non-zero when the daemon dies on its own.
//
// <tmp>/vibeboard-e2e-<port>.json is the seed manifest (project, comment ids, the seeded guest link) while the
// instance runs; e2e/vibeboard.ts reads it. VIBEBOARD_E2E_VERBOSE=1 streams the daemon's log.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { client, seed, SEED } from "./seed.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const VERBOSE = !!process.env.VIBEBOARD_E2E_VERBOSE;
const STOP_GRACE_MS = 12_000;

const say = (line) => process.stdout.write(`[vibeboard-e2e] ${line}\n`);

function usage(code) {
  process.stdout.write("Usage: node e2e/fixture/serve.mjs --port <n> [--keep]\n");
  process.exit(code);
}

function parseArgs(argv) {
  const out = { port: null, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port") out.port = Number(argv[++i]);
    else if (a.startsWith("--port=")) out.port = Number(a.slice(7));
    else if (a === "--keep") out.keep = true;
    else if (a === "-h" || a === "--help") usage(0);
    else {
      process.stderr.write(`serve.mjs: unknown argument "${a}"\n`);
      usage(2);
    }
  }
  if (!Number.isInteger(out.port) || out.port <= 0 || out.port > 65535) {
    process.stderr.write("serve.mjs: --port <n> is required (1-65535)\n");
    usage(2);
  }
  return out;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

function portFree(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}

// ------------------------------------------------------------------ the web app build

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "dist" || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
  }
}

/** What the build depends on: web/ (sources, public, config), the shared types web imports, package.json. */
function webKey() {
  const hash = createHash("sha256").update(REPO);
  const inputs = [...files(join(REPO, "web")), ...files(join(REPO, "src", "shared")), join(REPO, "package.json")].sort();
  for (const path of inputs) {
    const st = statSync(path);
    hash.update(`${relative(REPO, path)}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`);
  }
  return hash.digest("hex").slice(0, 16);
}

/** The built web app for the current web/ sources: reused while web/ is unchanged, else built (~2 s). */
function ensureWebBuild() {
  const cache = join(REPO, "node_modules", ".cache", "vibeboard-e2e");
  const dir = join(cache, `web-${webKey()}`);
  if (existsSync(join(dir, "index.html"))) return dir;
  const vite = join(REPO, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(vite)) throw new Error(`vite is not installed in ${REPO}: run pnpm install (or npm install) first.`);
  mkdirSync(cache, { recursive: true });
  const tmp = `${dir}.tmp-${process.pid}`;
  say("building the web app…");
  const t0 = Date.now();
  const res = spawnSync(process.execPath, [vite, "build", "--config", "web/vite.config.ts", "--outDir", tmp, "--emptyOutDir", "--logLevel", "error"], { cwd: REPO, encoding: "utf8" });
  if (res.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`vite build failed:\n${res.stderr || res.stdout}`);
  }
  try {
    renameSync(tmp, dir);
  } catch {
    rmSync(tmp, { recursive: true, force: true }); // another instance built the same sources first
  }
  say(`built the web app in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  // Keep the three newest builds; the others belong to older sources.
  const old = readdirSync(cache)
    .filter((n) => /^web-[0-9a-f]{16}$/.test(n) && join(cache, n) !== dir)
    .map((n) => ({ path: join(cache, n), at: statSync(join(cache, n)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .slice(2);
  for (const o of old) if (Date.now() - o.at > 3600_000) rmSync(o.path, { recursive: true, force: true });
  return dir;
}

// ------------------------------------------------------------------ the fixture folder

const manifestPath = (port) => join(tmpdir(), `vibeboard-e2e-${port}.json`);

/** <tmp>/vibeboard-e2e-<port>/, fresh. Refuses while another live serve.mjs owns it. */
function freshRoot(port) {
  const root = join(tmpdir(), `vibeboard-e2e-${port}`);
  const ownerFile = join(root, "owner.json");
  if (existsSync(root)) {
    let pid = null;
    try {
      pid = JSON.parse(readFileSync(ownerFile, "utf8")).pid;
    } catch {}
    if (pid && pid !== process.pid && alive(pid)) throw new Error(`another fixture instance for port ${port} is running (pid ${pid}, ${root}).`);
    killLeftoverDevServers(join(root, "home"));
    rmSync(root, { recursive: true, force: true });
  }
  mkdirSync(join(root, "home"), { recursive: true, mode: 0o700 });
  writeFileSync(ownerFile, `${JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() })}\n`);
  return root;
}

/** Fixture folders and manifests whose serve.mjs died without cleaning up (SIGKILL). */
function sweepStale() {
  for (const name of readdirSync(tmpdir())) {
    const m = /^vibeboard-e2e-(\d+)(\.json)?$/.exec(name);
    if (!m) continue;
    const path = join(tmpdir(), name);
    try {
      const file = m[2] ? path : join(path, "owner.json");
      const { pid } = JSON.parse(readFileSync(file, "utf8"));
      if (pid && alive(pid)) continue;
    } catch {}
    if (!m[2]) killLeftoverDevServers(join(path, "home"));
    rmSync(path, { recursive: true, force: true });
  }
}

/** Dev servers a daemon that did not stop cleanly left running (their pids are in its dev_servers table). */
function killLeftoverDevServers(home) {
  const dbFile = join(home, "vibeboard.db");
  if (!existsSync(dbFile)) return;
  let rows = [];
  try {
    const res = spawnSync(process.execPath, ["--no-warnings", "-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1], { readOnly: true }); console.log(JSON.stringify(db.prepare("SELECT pid FROM dev_servers WHERE pid IS NOT NULL").all()));`, dbFile], { encoding: "utf8", timeout: 10_000 });
    rows = JSON.parse(res.stdout || "[]");
  } catch {
    return;
  }
  for (const { pid } of rows) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGTERM");
      } catch {}
    }
  }
}

// ------------------------------------------------------------------ the daemon

/** Starts e2e/fixture/daemon.mjs on `port` (0: any); resolves { child, origin } once it listens. It is `current` from the spawn on. */
function startDaemon({ home, port, webRoot }) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("VIBEBOARD_") && !key.startsWith("VIBEBOARD_E2E_")) delete env[key];
  env.VIBEBOARD_HOME = home;
  const child = spawn(process.execPath, [join(HERE, "daemon.mjs"), "--port", String(port), "--web-root", webRoot], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  current = child;
  const tail = [];
  const keep = (line) => {
    tail.push(line);
    if (tail.length > 40) tail.shift();
    if (VERBOSE) process.stderr.write(`[daemon] ${line}\n`);
  };
  let buffered = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the daemon did not start in 60 s:\n${tail.join("\n")}`));
    }, 60_000);
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      let nl;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch {}
        if (msg?.event === "listening") {
          clearTimeout(timer);
          resolve({ child, origin: msg.origin, port: msg.port, tail });
        } else keep(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      for (const line of chunk.split("\n")) if (line.trim()) keep(line);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`the daemon exited (${signal ?? `code ${code}`}) before it listened:\n${tail.join("\n")}`));
    });
  });
}

function stopChild(child, graceMs = STOP_GRACE_MS) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, graceMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

// ------------------------------------------------------------------ main

const { port, keep } = parseArgs(process.argv.slice(2));
let root = null;
let current = null; // the running daemon child
let shuttingDown = null;

async function shutdown(code, why) {
  if (shuttingDown) return shuttingDown;
  shuttingDown = (async () => {
    if (why) say(why);
    await stopChild(current);
    if (root) {
      killLeftoverDevServers(join(root, "home"));
      if (keep) say(`kept ${root}`);
      else rmSync(root, { recursive: true, force: true });
    }
    rmSync(manifestPath(port), { force: true });
    process.exit(code);
  })();
  return shuttingDown;
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => void shutdown(0, `${signal}: stopping`));

try {
  if (!(await portFree(port))) throw new Error(`port ${port} is in use: pick another --port.`);
  sweepStale();
  root = freshRoot(port);
  const home = join(root, "home");
  const webRoot = ensureWebBuild();

  // Seed on a private port: nothing answers on --port until the board is complete.
  const t0 = Date.now();
  const first = await startDaemon({ home, port: 0, webRoot });
  say(`seeding (private daemon at ${first.origin}, home ${home})…`);
  const manifest = await seed({ origin: first.origin, root, repoRoot: REPO, port, log: (line) => say(line) });
  await stopChild(current);
  current = null;
  if (shuttingDown) await shuttingDown;

  const served = await startDaemon({ home, port, webRoot });
  current.once("exit", (code, signal) => void shutdown(1, `the daemon exited on its own (${signal ?? `code ${code}`}):\n${served.tail.join("\n")}`));
  const board = await client(served.origin).get(`/api/p/${SEED.project.slug}/board`);
  if ((board.screens ?? []).filter((s) => s.current).length < SEED.screens.length) throw new Error("the seeded board lost its screens across the restart");
  writeFileSync(manifestPath(port), `${JSON.stringify({ ...manifest, origin: served.origin, port, home, root, pid: process.pid }, null, 2)}\n`);
  say(`ready at ${served.origin} · project "${SEED.project.slug}", ${board.screens.length} screens · seeded in ${manifest.seedSeconds} s, up in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
} catch (err) {
  await shutdown(1, `failed: ${err instanceof Error ? err.message : String(err)}`);
}
