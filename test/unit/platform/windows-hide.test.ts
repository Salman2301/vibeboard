// Every process the daemon starts hides its window: on Windows a child (a detached one above all) otherwise opens a
// console window of its own, and the daemon runs git and other tools all the time, so windows would flash constantly.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "../../../src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : /\.(ts|mjs)$/.test(e.name) ? [join(dir, e.name)] : []));
}

/** The text of each call `name(...)`, up to its closing parenthesis. */
function calls(text: string, names: string[]): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?<![\\w.])(?:${names.join("|")})\\(`, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    for (; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")" && --depth === 0) break;
    }
    // A method or interface member named spawn(...) is a declaration, not a call: its parameters are followed by a
    // return type (`): Handle`) or a body (`) {`).
    const atLineStart = /^\s*$/.test(text.slice(text.lastIndexOf("\n", m.index) + 1, m.index));
    if (atLineStart && /^\s*[:{]/.test(text.slice(i + 1))) continue;
    out.push(text.slice(m.index, i + 1));
  }
  return out;
}

test("every child process the daemon starts is started with windowsHide", () => {
  const missing: string[] = [];
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    const imported = /import\s*\{([^}]*)\}\s*from\s*"node:child_process"/.exec(text);
    if (!imported) continue;
    // The local names of the functions that start a process (`spawn as nodeSpawn` is called as nodeSpawn).
    const names = imported[1]
      .split(",")
      .map((s) => s.trim().split(/\s+as\s+/))
      .filter(([name]) => /^(spawn|spawnSync|execFile|execFileSync|exec|execSync)$/.test(name))
      .map((parts) => parts.at(-1) as string);
    if (!names.length) continue;
    for (const call of calls(text, names)) {
      if (!call.includes("windowsHide")) missing.push(`${relative(SRC, file)}: ${call.split("\n")[0].slice(0, 100)}`);
    }
  }
  assert.deepEqual(missing, []);
});
