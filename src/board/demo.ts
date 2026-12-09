// The demo project behind Home's "Try the demo project": a copy of examples/demo-web (a four-page web app with
// two Playwright flows) made a git repo at <home>/demo/pulse, then added like any other project. A new user sees
// a captured board in seconds without pointing vibeboard at their own repo first.
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HttpError } from "../core/context.ts";
import { runGit } from "./git.ts";

/** The demo app shipped with vibeboard. */
export const DEMO_SOURCE = fileURLToPath(new URL("../../examples/demo-web", import.meta.url));

/** Where the demo repo lives: vibeboard's own data folder, never the user's projects. */
export const demoRoot = (home: string): string => join(home, "demo", "pulse");

// The demo's first commit is vibeboard's, not the user's: a fixed identity and no signing (a password manager's
// signing agent would prompt for a repo the user never made).
const DEMO_IDENT = { GIT_AUTHOR_NAME: "vibeboard", GIT_AUTHOR_EMAIL: "vibeboard@local", GIT_COMMITTER_NAME: "vibeboard", GIT_COMMITTER_EMAIL: "vibeboard@local" };
const SKIP = new Set(["node_modules", "test-results", "playwright-report", ".git"]);

async function git(cwd: string, args: string[], env?: Record<string, string>): Promise<void> {
  const r = await runGit(cwd, args, { env });
  if (r.code !== 0) throw new HttpError(500, `Could not make the demo repo: git ${args[0]} failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`, "demo_failed");
}

/** The demo repo at <home>/demo/pulse, made from `source` when it is not there yet; its path. */
export async function ensureDemoRepo(home: string, source = DEMO_SOURCE): Promise<string> {
  const root = demoRoot(home);
  if (existsSync(join(root, ".git"))) return root;
  if (!existsSync(join(source, "vibeboard.config.json"))) throw new HttpError(404, "The demo app is not part of this install (examples/demo-web is missing).", "no_demo");
  rmSync(root, { recursive: true, force: true }); // a copy that stopped half way
  mkdirSync(dirname(root), { recursive: true });
  cpSync(source, root, { recursive: true, filter: (from) => !relative(source, from).split(sep).some((part) => SKIP.has(part)) });
  await git(root, ["init", "-q", "-b", "main"]);
  await git(root, ["add", "-A"]);
  await git(root, ["-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "Pulse demo app"], DEMO_IDENT);
  return root;
}
