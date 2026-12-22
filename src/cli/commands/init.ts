// `vibeboard init [path or repo URL]`: add the repo at path as a vibeboard project, cloning it first when it is given
// as a URL. Detects its apps and e2e flows, shows the proposed vibeboard.config.json, adds the project, starts capturing
// the existing flows, offers the MCP registration and prints the board URL.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CONFIG_FILE } from "../../shared/config.ts";
import type { VibeBoardConfig } from "../../shared/config.ts";
import { parseRepoRef, repoLabel, sameRepo } from "../../shared/templates.ts";
import type { CloneResult, CloneState } from "../../shared/templates.ts";
import type { Project, ProjectSummary, Run } from "../../shared/types.ts";
import { CliError, UsageError, confirm, flagBool, flagString, renderTable } from "../args.ts";
import type { Io } from "../args.ts";
import { OK, WARN } from "../command.ts";
import type { Command } from "../command.ts";
import { DaemonError, isMissingRoute } from "../daemon.ts";
import type { DaemonClient } from "../daemon.ts";
import { connect, enc, gitMainRoot, samePath } from "../project.ts";
import { collectShots, followRuns, printRunResults } from "../runs.ts";
import { clientName, installClients } from "./mcp.ts";
import { clientDetected, installEnv, mcpStatus, MCP_CLIENTS } from "../../mcp/install.ts";
import { helperAction } from "../../runner/helpers.ts";

export function boardUrl(client: DaemonClient, project: Pick<Project, "slug">): string {
  return `${client.origin}/p/${enc(project.slug)}/board`;
}

function describeConfig(io: Io, config: VibeBoardConfig): void {
  const apps = Object.entries(config.apps ?? {});
  if (apps.length) {
    io.out(renderTable(["APP", "TITLE", "PLATFORM", "RUNNER", "FLOWS"], apps.map(([id, app]) => [id, app.title, app.platform, app.runner, app.flowsDir])));
  } else {
    io.out("No apps with e2e flows found yet.");
  }
  for (const [name, service] of Object.entries(config.services ?? {})) {
    const port = service.port.fixed ?? (service.port.range ? service.port.range.join("-") : "auto");
    io.out(`Service ${name}: ${service.start} (port ${port}${service.cwd ? `, in ${service.cwd}` : ""})`);
  }
  if (config.worktree?.install) io.out(`Task worktrees install with: ${config.worktree.install}`);
  if (config.worktree?.copyFiles?.length) io.out(`Task worktrees get copies of: ${config.worktree.copyFiles.join(", ")}`);
}

/** Offer the user-scope MCP registration for clients found on this machine that lack it. */
async function offerMcp(io: Io, yes: boolean): Promise<void> {
  const env = installEnv();
  const missing = MCP_CLIENTS.filter((c) => clientDetected(c, env) && !mcpStatus(c, env).present);
  if (!missing.length) return;
  const names = missing.map(clientName).join(", ");
  if (!yes && !io.interactive) {
    io.out(`${WARN} vibeboard is not registered with ${names}: run \`vibeboard mcp install\` so agents can capture screens.`);
    return;
  }
  if (await confirm(io, `Register the vibeboard MCP server with ${names}?`, yes)) await installClients(io, missing, env);
}

interface HelperFile {
  path: string;
  content: string;
  /** Fingerprints of the texts earlier versions generated for it (helperHash): such a copy was never edited. */
  replaces: string[];
}

/** The daemon's helper files; `replaces` is missing from older daemons (nothing is then replaced). */
function helperList(body: unknown): HelperFile[] {
  const raw = body && typeof body === "object" && !Array.isArray(body) && "files" in body ? (body as { files: unknown }).files : body;
  const replaces = (f: { replaces?: unknown }) => (Array.isArray(f.replaces) ? f.replaces.filter((h): h is string => typeof h === "string") : []);
  if (Array.isArray(raw)) {
    return raw
      .filter((f): f is Omit<HelperFile, "replaces"> & { replaces?: unknown } => !!f && typeof f.path === "string" && typeof f.content === "string")
      .map((f) => ({ path: f.path, content: f.content, replaces: replaces(f) }));
  }
  if (raw && typeof raw === "object") return Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string").map(([path, content]) => ({ path, content, replaces: [] }));
  return [];
}

/**
 * Writes the launch subflow / Playwright helper. A copy an earlier version generated and nobody edited is replaced
 * (so a repo gets signIn() and expectAccess()); a file the user changed is never overwritten.
 */
export async function writeHelpers(io: Io, client: Pick<DaemonClient, "get">, project: Pick<Project, "root" | "slug">): Promise<void> {
  let body: unknown;
  try {
    body = await client.get<unknown>(`/api/p/${enc(project.slug)}/helpers`);
  } catch (err) {
    if (isMissingRoute(err)) return io.out(`${WARN} This vibeboard daemon cannot provide helper files yet; skipped --write-helpers.`);
    throw err;
  }
  const files = helperList(body);
  if (!files.length) return io.out("No helper files apply to this project's apps.");
  for (const file of files) {
    const target = resolve(project.root, file.path);
    const rel = relative(project.root, target);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      io.out(`${WARN} Skipped ${file.path}: outside the repo`);
      continue;
    }
    const action = helperAction(existsSync(target) ? readFileSync(target, "utf8") : null, file);
    if (action === "current") io.out(`${OK} ${rel} is up to date`);
    if (action === "edited") io.out(`${WARN} ${rel} exists and differs; left as is`);
    if (action === "current" || action === "edited") continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
    io.out(action === "replace" ? `${OK} Updated ${rel} (an older generated copy)` : `${OK} Wrote ${rel}`);
  }
}

async function explore(io: Io, client: DaemonClient, project: Project, wait: boolean): Promise<number> {
  let runs: Run[];
  try {
    runs = await client.post<Run[]>(`/api/p/${enc(project.slug)}/explore`);
  } catch (err) {
    if (isMissingRoute(err)) {
      io.out(`${WARN} This vibeboard daemon cannot run flows yet; capture from the board when it can.`);
      return 0;
    }
    io.out(`${WARN} Could not start capturing: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (!runs.length) {
    io.out("No flows to run yet: use Explore with T3 on the board to write the first ones.");
    return 0;
  }
  const flows = runs.reduce((n, r) => n + r.flowIds.length, 0);
  io.out(`Capturing ${flows} flow${flows === 1 ? "" : "s"} (${runs.map((r) => r.app).join(", ")}); screenshots land on the board as they finish.`);
  if (!wait) return 0;
  const { runs: done } = await followRuns(io, client, runs);
  printRunResults(io, client, await collectShots(client, project.slug, done));
  return done.every((r) => r.status === "passed") ? 0 : 1;
}

/** One request waits this long for a clone. Node gives up on any answer after five minutes, and a big repository can take longer. */
const CLONE_WAIT_MS = 4 * 60_000;
const CLONE_POLL_MS = 1_000;

/**
 * Clones the repository `given` names, through the daemon, into `into` (default: the current directory, like git
 * clone), and returns the clone's folder. Says how far it is on stderr; Ctrl-C cancels it.
 */
async function clone(io: Io, client: DaemonClient, given: string, url: string, into: string | undefined): Promise<string> {
  const parent = resolve(io.cwd, into?.replace(/^~(?=\/|$)/, homedir()) ?? ".");
  io.out(`Cloning ${repoLabel(url)} into ${parent}…`);
  let done: CloneResult | null = null;
  let said = "";
  const tell = async () => {
    const at = (await client.get<{ cloning?: CloneState[] }>("/api/templates").catch(() => null))?.cloning?.find((c) => sameRepo(c.repo, url));
    const line = at && at.progress !== null ? `${at.stage} ${Math.floor(at.progress * 10) * 10}%` : said;
    if (!done && line !== said) io.err(`  ${line}`);
    said = line;
  };
  const cancel = () => void client.post("/api/projects/clone/cancel", { repo: given, parent }).catch(() => process.exit(130));
  const telling = setInterval(() => void tell(), CLONE_POLL_MS);
  process.once("SIGINT", cancel);
  try {
    while (!done) {
      try {
        done = await client.post<CloneResult>("/api/projects/clone", { repo: given, parent }, { timeoutMs: CLONE_WAIT_MS });
      } catch (err) {
        // Asking again waits for the same clone, as long as the daemon is there.
        const waited = err instanceof DaemonError && err.status === 0 && (await client.get("/api/health").then(() => true, () => false));
        if (!waited) throw err;
      }
    }
  } finally {
    clearInterval(telling);
    process.off("SIGINT", cancel);
  }
  if (done.existed) io.out(`${OK} ${done.root} is already a clone of it.`);
  else io.out(`${OK} Cloned. ${done.remote === "origin" ? "You can push to it, so its remote is origin." : "Its remote is upstream: vibeboard never pushes to it."}`);
  return done.root;
}

export const init: Command = {
  name: "init",
  summary: "Add a repo (a folder, or a URL to clone) as a vibeboard project and start capturing its flows",
  usage: `Usage: vibeboard init [path or repo URL] [--into <folder>] [--yes] [--name <name>] [--write-helpers] [--no-explore] [--wait] [--no-mcp] [--show-config]

Adds the git repo containing path (default: the current directory) to vibeboard, or clones
the repo at a URL (GitHub's owner/repo works too) and adds that. Then it
detects its apps and e2e flows (Maestro .maestro dirs, Playwright specs), shows the
proposed vibeboard.config.json for confirmation, adds the project (writing the config if the
repo has none), runs the existing flows so the board fills, offers to register the MCP
server with your agent clients, and prints the board URL. Starts the daemon if needed.

Options:
  --into <folder>  Where a URL's clone goes (default: the current directory)
  --yes            Do not ask: accept the proposed config and register MCP
  --name <name>    Project name (default: from the repo)
  --write-helpers  Also write vibeboard's helper files (Maestro launch subflow, Playwright shot helper)
  --no-explore     Do not run the existing flows now
  --wait           Wait for the first captures and print their screenshots
  --no-mcp         Do not offer the MCP registration
  --show-config    Print the full proposed config as JSON`,
  flags: { into: "string", yes: "boolean", name: "string", "write-helpers": "boolean", "no-explore": "boolean", wait: "boolean", "no-mcp": "boolean", "show-config": "boolean" },
  async run(args, io) {
    if (args.positionals.length > 1) throw new UsageError(`Unexpected argument "${args.positionals[1]}"`);
    const yes = flagBool(args, "yes");
    const given = args.positionals[0] ?? ".";
    const into = flagString(args, "into");
    const path = resolve(io.cwd, given);
    // A folder that is there wins: `apps/shop` is one before it is GitHub's apps/shop.
    const url = existsSync(path) ? null : parseRepoRef(given)?.url;
    if (into !== undefined && !url) throw new UsageError("--into goes with a repo URL to clone.");
    if (!url && !existsSync(path)) throw new CliError(`${path} does not exist, and "${given}" is not a repo URL.`);
    const local = url ? null : await gitMainRoot(path);
    if (!url && !local) throw new CliError(`${path} is not inside a git repository. vibeboard ties every screenshot to a git state: run \`git init\` first.`);

    const client = await connect(io);
    const root = local ?? (await clone(io, client, given, url as string, into));
    const existing = (await client.get<ProjectSummary[]>("/api/projects")).find((p) => samePath(p.root, root));
    let project: Project;
    if (existing) {
      project = existing;
      io.out(`${root} is already the vibeboard project "${existing.name}".`);
    } else {
      const hasConfig = existsSync(join(root, CONFIG_FILE));
      io.out(`Looking at ${root}…`);
      const detected = await client.post<{ config: VibeBoardConfig; notes: string[] }>("/api/projects/detect", { root }, { timeoutMs: 120_000 });
      io.out(hasConfig ? `\nUsing the repo's ${CONFIG_FILE}:` : `\nProposed ${CONFIG_FILE}:`);
      describeConfig(io, detected.config);
      for (const note of detected.notes) io.out(`  · ${note}`);
      if (flagBool(args, "show-config")) io.out(`\n${JSON.stringify(detected.config, null, 2)}`);
      io.out("");
      const question = hasConfig ? `Add ${root} to vibeboard?` : `Add ${root} to vibeboard and write ${CONFIG_FILE}?`;
      if (!(await confirm(io, question, yes))) {
        io.out("Nothing changed.");
        return 1;
      }
      const add = (commitConfig: boolean) =>
        client.post<Project>(
          "/api/projects",
          { root, name: flagString(args, "name"), config: hasConfig ? undefined : detected.config, commitConfig },
          { timeoutMs: 120_000 },
        );
      // In a fresh clone the config is committed too (as Add project does): thread checkouts start from a commit. When git
      // refuses (a locked signing key, a hook), the project is added all the same.
      let committed = !!url && !hasConfig;
      project = await add(committed).catch((err: unknown) => {
        if (!(err instanceof DaemonError) || err.code !== "commit_failed") throw err;
        committed = false;
        return add(false);
      });
      const wrote = committed ? ` and committed its ${CONFIG_FILE}` : ` and wrote ${CONFIG_FILE} (commit it so tasks and teammates share it)`;
      io.out(`${OK} Added "${project.name}"${hasConfig ? "" : wrote}.`);
    }

    if (flagBool(args, "write-helpers")) await writeHelpers(io, client, project);
    let code = 0;
    if (!existing && !flagBool(args, "no-explore")) code = await explore(io, client, project, flagBool(args, "wait"));
    if (!flagBool(args, "no-mcp")) await offerMcp(io, yes);
    io.out(`\nBoard: ${boardUrl(client, project)}`);
    return code;
  },
};
