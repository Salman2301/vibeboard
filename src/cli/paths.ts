// Where vibeboard lives on this machine: its home, its bin script, its version.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** ~/.vibeboard, or $VIBEBOARD_HOME. */
export function defaultHome(): string {
  return process.env.VIBEBOARD_HOME || join(homedir(), ".vibeboard");
}

/** Absolute path of bin/vibeboard.mjs in this checkout of vibeboard. */
export const BIN_PATH = fileURLToPath(new URL("../../bin/vibeboard.mjs", import.meta.url));

export const VERSION: string = readVersion();

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
