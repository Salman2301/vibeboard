// Config command lines run in a POSIX shell: /bin/sh, and on Windows the sh of Git for Windows (cmd.exe without it).
import assert from "node:assert/strict";
import { win32 } from "node:path";
import { test } from "node:test";
import { gitShell, shellFor } from "../../../src/platform/shell.ts";

test("config commands run in /bin/sh on macOS and Linux", () => {
  assert.deepEqual(shellFor("pnpm exec vite --port 4330", "linux"), { file: "/bin/sh", args: ["-c", "pnpm exec vite --port 4330"] });
  assert.deepEqual(shellFor("npm ci", "darwin").file, "/bin/sh");
});

test("on Windows they run in Git for Windows' sh, found next to the git on PATH", () => {
  const files = new Set([win32.join("D:\\Tools\\Git\\cmd", "git.exe"), win32.join("D:\\Tools\\Git", "bin", "sh.exe")]);
  const env = { PATH: "C:\\Windows\\system32;D:\\Tools\\Git\\cmd", ComSpec: "C:\\Windows\\system32\\cmd.exe" };
  assert.equal(gitShell(env, (p) => files.has(p)), win32.join("D:\\Tools\\Git", "bin", "sh.exe"));
  assert.deepEqual(shellFor("pnpm install && pnpm exec prisma generate", "win32", env, (p) => files.has(p)), {
    file: win32.join("D:\\Tools\\Git", "bin", "sh.exe"),
    args: ["-c", "pnpm install && pnpm exec prisma generate"],
  });
});

test("on Windows without Git they run in cmd.exe", () => {
  assert.deepEqual(shellFor("npm ci", "win32", { PATH: "C:\\Windows", ComSpec: "C:\\Windows\\system32\\cmd.exe" }, () => false), {
    file: "C:\\Windows\\system32\\cmd.exe",
    args: ["/d", "/s", "/c", "npm ci"],
  });
});
