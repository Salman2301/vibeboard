// The vibeboard daemon of an e2e fixture instance: src/daemon/main.ts from this checkout, with its own home,
// port and web root (the fixture's own build of web/, never the checkout's web/dist). Started by serve.mjs:
//   VIBEBOARD_HOME=<home> node e2e/fixture/daemon.mjs --port <n> --web-root <dir>
// Prints one JSON line {"event":"listening","origin","port","pid"} on stdout once it serves; SIGTERM/SIGINT
// stop it cleanly (the dev servers it started stop with it). A second signal while stopping is ignored.
//
// Before the first start the fresh home gets the fixture's settings, so the instance never reaches outside:
// T3 points at a port nothing listens on (never paired, and the board looks the same with or without a local
// T3), and the one-time zrok detection is marked done (no reserved share is ever adopted, no tunnel).
import { openDb } from "../../src/core/db.ts";
import { startDaemon } from "../../src/daemon/main.ts";

/** Settings overrides of every fixture home (kv "settings"; see src/platform/settings.ts). */
const PRESET_SETTINGS = { t3: { baseUrl: "http://127.0.0.1:9" }, share: { tunnel: "none" }, notifications: { macos: false } };

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const home = process.env.VIBEBOARD_HOME;
if (!home) {
  console.error("daemon.mjs: VIBEBOARD_HOME must be set (the fixture never uses ~/.vibeboard).");
  process.exit(2);
}
const port = Number(arg("port") ?? "0");
const webRoot = arg("web-root");

const db = openDb(home);
try {
  const at = new Date().toISOString();
  const preset = db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING");
  preset.run("settings", JSON.stringify(PRESET_SETTINGS), at);
  preset.run("share.detected", at, at);
} finally {
  db.close();
}

const daemon = await startDaemon({ home, port, webRoot, host: "127.0.0.1", handleSignals: false, logToStderr: !!process.env.VIBEBOARD_E2E_VERBOSE });
process.stdout.write(`${JSON.stringify({ event: "listening", origin: daemon.origin, port: daemon.port, pid: process.pid })}\n`);

let stopping = null;
const stop = () =>
  (stopping ??= daemon.stop().then(
    () => process.exit(0),
    (err) => {
      console.error("daemon.mjs: shutdown failed", err);
      process.exit(1);
    },
  ));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("SIGHUP", stop);
process.on("unhandledRejection", (reason) => console.error("daemon.mjs: unhandled rejection", reason));
