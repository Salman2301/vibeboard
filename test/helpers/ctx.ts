// Test scaffolding: a Ctx backed by a fresh temp home and database, and throwaway git repos.
// Services start empty; a test registers the real service under test and stubs the rest.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Ctx, EventBus, Logger, Services } from "../../src/core/context.ts";
import type { VibeBoardEvent } from "../../src/shared/types.ts";

const SCHEMA = join(dirname(fileURLToPath(import.meta.url)), "../../src/core/schema.sql");

export interface TestCtx extends Ctx {
  events: VibeBoardEvent[];
  cleanup(): void;
}

export function createTestCtx(overrides: Partial<Services> = {}): TestCtx {
  const home = mkdtempSync(join(tmpdir(), "vibeboard-test-"));
  const db = new DatabaseSync(join(home, "vibeboard.db"));
  db.exec(readFileSync(SCHEMA, "utf8"));
  const events: VibeBoardEvent[] = [];
  const listeners = new Set<(e: VibeBoardEvent, seq: number) => void>();
  let seq = 0;
  const bus: EventBus = {
    emit(event) {
      seq += 1;
      events.push(event);
      for (const l of listeners) l(event, seq);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const quiet = process.env.VIBEBOARD_TEST_LOG ? console.log : () => {};
  const log: Logger = { debug: quiet, info: quiet, warn: quiet, error: quiet };
  return {
    db,
    home,
    port: 0,
    origin: "http://127.0.0.1:0",
    dev: false,
    bus,
    log,
    services: { ...(overrides as Services) },
    events,
    cleanup() {
      try {
        db.close();
      } catch {}
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** process.env for a temp repo's git: isolated from the user's git config (commit signing, hooks…), a test identity. */
function repoEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "vibeboard test", GIT_AUTHOR_EMAIL: "test@vibeboard.local", GIT_COMMITTER_NAME: "vibeboard test", GIT_COMMITTER_EMAIL: "test@vibeboard.local" };
  // Inherited repo overrides (the suite run from a git hook) would send every command to another repo.
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  return env;
}

export interface TempRepo {
  root: string;
  /** git in the repo: trimmed stdout. */
  git: (...args: string[]) => string;
  write: (path: string, content: string) => void;
  cleanup: () => void;
}

/** A git repo in a temp dir with one commit; files maps path -> content. */
export function createTempRepo(files: Record<string, string> = { "README.md": "# demo\n" }, branch = "main"): TempRepo {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-repo-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: repoEnv() }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  git("init", "-q", "-b", branch);
  for (const [path, content] of Object.entries(files)) write(path, content);
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  return { root, git, write, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A tiny valid PNG (w x h, solid RGBA colour) without dependencies. */
export function solidPng(w: number, h: number, rgba: [number, number, number, number]): Buffer {
  // Built lazily from zlib to keep the helper dependency-free.
  const { deflateSync } = require_zlib();
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    for (let x = 0; x < w; x++) raw.set(rgba, y * (w * 4 + 1) + 1 + x * 4);
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

import * as zlib from "node:zlib";
function require_zlib() {
  return zlib;
}

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c;
}
