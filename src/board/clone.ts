// Cloning a repository for Add project ("Start from a template", or a repository the owner pastes). The clone's
// remote is named `upstream`, not `origin`: the repository is usually someone else's, and vibeboard only ever pushes
// to `origin`, so nothing done on the board can reach it by accident.
import { existsSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { HttpError } from "../core/context.ts";
import { parseRepoRef } from "../shared/templates.ts";
import { gitOutput, runGit, userGit } from "./git.ts";

const CLONE_TIMEOUT_MS = 10 * 60_000;

/** `~/x` and `~` as absolute paths. */
export function expandHome(path: string, home = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/**
 * The folder new clones go into by default: the folder holding most of the owner's projects (vibeboard's own demo
 * left out), else ~/vibeboard-apps.
 */
export function defaultCloneParent(roots: string[], dataHome: string, home = homedir()): string {
  const counts = new Map<string, number>();
  for (const root of roots) {
    if (root.startsWith(dataHome)) continue;
    const parent = dirname(root);
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [parent, n] of counts) if (!best || n > (counts.get(best) ?? 0)) best = parent;
  return best ?? join(home, "vibeboard-apps");
}

/**
 * Clone what the owner gave (see parseRepoRef, or the absolute path of a local repo to use as a template) into `parent/<repo name>`; the clone's absolute path. A folder that
 * is already a clone of the same repository is returned as it is, so trying again after a failed add is safe.
 */
export async function cloneRepo(input: string, parent: string): Promise<{ root: string; url: string; existed: boolean }> {
  const local = input.trim().startsWith("/") || input.trim().startsWith("~") ? resolve(expandHome(input.trim())) : null;
  if (local && !existsSync(join(local, ".git"))) throw new HttpError(400, `${local} is not a git repository.`, "bad_repo");
  const ref = local ? { url: local, name: basename(local) } : parseRepoRef(input);
  if (!ref) throw new HttpError(400, "That doesn't look like a git repository. Paste a GitHub URL, owner/repo, or a git URL.", "bad_repo");
  if (!parent.trim().startsWith("/") && !parent.trim().startsWith("~")) throw new HttpError(400, "Use an absolute folder (starting with / or ~).", "bad_parent");
  const base = resolve(expandHome(parent.trim()));
  const root = join(base, ref.name);
  if (existsSync(root)) {
    if (existsSync(join(root, ".git"))) {
      const remotes = await runGit(root, ["remote", "-v"]);
      const same = remotes.stdout.split("\n").some((line) => sameRepo(line.split(/\s+/)[1] ?? "", ref.url));
      if (same) return { root, url: ref.url, existed: true };
    }
    if (readdirSync(root).length > 0) throw new HttpError(409, `${root} already exists. Pick another folder.`, "clone_exists");
  }
  await mkdir(base, { recursive: true });
  const r = await userGit(base, ["clone", "--origin", "upstream", "--", ref.url, basename(root)], { timeoutMs: CLONE_TIMEOUT_MS });
  if (r.code !== 0) {
    const out = gitOutput(r, 600);
    const hint = /could not read Username|Authentication failed|not found|Repository not found/i.test(out) ? " Check the URL; a private repository needs git credentials on this machine." : "";
    throw new HttpError(502, `git clone failed: ${out}${hint}`, "clone_failed");
  }
  return { root, url: ref.url, existed: false };
}

function sameRepo(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/\.git$/, "").replace(/\/$/, "").toLowerCase();
  return norm(a) === norm(b);
}
