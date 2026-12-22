// Runs a repo's `yarn` commands with the Yarn its lockfile was written by. A classic (v1) yarn.lock cannot be used by
// Yarn 2+: `yarn install --frozen-lockfile` fails ("the lockfile would have been modified") and `yarn vite dev` answers
// "this package doesn't seem to be present in your lockfile". On a machine whose `yarn` is a newer one, the command
// goes through `npx -y yarn@1.22.22` instead.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const CLASSIC_YARN = "npx -y yarn@1.22.22";

/** `yarn` where a shell command starts: at the beginning, after `&&`, `||`, `;`, `|` or `(`, and after VAR=value pairs. */
const YARN_COMMAND = /(^\s*|(?:&&|\|\||;|\||\()\s*)((?:[A-Za-z_]\w*=\S*\s+)*)yarn(?=\s|$)/g;

/** The command with every `yarn` in it run by Yarn 1. */
export const withClassicYarn = (command: string): string => command.replace(YARN_COMMAND, `$1$2${CLASSIC_YARN}`);

/** Whether a checkout's yarn.lock is a classic (v1) one. */
export async function hasClassicYarnLock(checkout: string): Promise<boolean> {
  const head = await readFile(join(checkout, "yarn.lock"), "utf8").catch(() => "");
  return head.slice(0, 400).includes("# yarn lockfile v1");
}

/** The major version of the `yarn` that runs in a checkout (Corepack may pin one there); null when there is none. */
function yarnMajor(checkout: string): Promise<number | null> {
  return new Promise((done) => {
    execFile("yarn", ["--version"], { cwd: checkout, encoding: "utf8", timeout: 15_000, windowsHide: true, env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" } }, (error, stdout) => {
      const major = error ? NaN : Number(/^(\d+)\./m.exec(stdout.trim())?.[1]);
      done(Number.isFinite(major) ? major : null);
    });
  });
}

/** The command as this checkout can run it: unchanged unless it calls `yarn` on a v1 lockfile and `yarn` is not Yarn 1. */
export async function yarnFor(command: string, checkout: string, major: (checkout: string) => Promise<number | null> = yarnMajor): Promise<string> {
  const classic = withClassicYarn(command);
  if (classic === command || !(await hasClassicYarnLock(checkout))) return command;
  return (await major(checkout)) === 1 ? command : classic;
}
