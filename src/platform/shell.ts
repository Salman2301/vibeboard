// The shell a command line from vibeboard.config.json runs in (dev servers, installs, fixtures, local environments).
// Those commands are POSIX shell: /bin/sh, and on Windows the sh that Git for Windows ships (cmd.exe without it).
import { existsSync } from "node:fs";
import { win32 } from "node:path";

/** The program and arguments that run `command` in this machine's shell. */
export function shellFor(command: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): { file: string; args: string[] } {
  if (platform !== "win32") return { file: "/bin/sh", args: ["-c", command] };
  const sh = gitShell(env, exists);
  return sh ? { file: sh, args: ["-c", command] } : { file: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] };
}

/** Git for Windows' sh.exe, next to the git on PATH or in its usual install folders; null when there is none. */
export function gitShell(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string | null {
  const roots: string[] = [];
  for (const dir of (env.PATH ?? env.Path ?? "").split(";")) if (dir && exists(win32.join(dir, "git.exe"))) roots.push(win32.dirname(dir));
  for (const base of [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs")]) if (base) roots.push(win32.join(base, "Git"));
  for (const root of roots) {
    for (const sh of [win32.join(root, "bin", "sh.exe"), win32.join(root, "usr", "bin", "sh.exe")]) if (exists(sh)) return sh;
  }
  return null;
}
