// The code viewer's server side (docs/plans/git-and-code.md, decisions 2, 3, 12 and 13; step B2). A read answers a
// file of the page's checkout as it is on disk, uncommitted edits included (a page without a checkout: at its head),
// with the sha-256 of the bytes read. A save is compare-and-swap in a writable checkout only (the main checkout, the
// owner's own worktree): it names that hash as `base` and is refused with 409 file_changed, `details: CodeConflict`
// (the hash now, null when the file is gone), when the file moved on disk since, unless `force`; `base: null` makes a
// new file in a folder that exists. Writes stay inside the checkout: no `..`, nothing named like `.git` in any case or
// spelling the file system folds onto it (nor inside the checkout's git dir by inode), no symlink anywhere on the
// path, the folder's real path inside the checkout's; a temp file in the same folder (`.<name>.vibeboard-<hex>.tmp`)
// is renamed over the old file, its mode kept, and removed on any failure. Binary files and files over 512 KB are
// never saved. A save answers the screens the file touches (board.scopeFor, "none" when it finds nothing) and, with
// settings git.recaptureOnSave, queues their capture (trigger "edit"; a worktree page's as page shots). Saving while a
// capture runs on the checkout is allowed: the answer says that run will be tainted. findComponent greps the checkout
// (untracked files too) for a component's definition; locateCode refines an element map's site (pure helpers below).
// The routes (code-routes.ts) are owner-only.
import { createHash, randomBytes } from "node:crypto";
import { constants, realpathSync, statSync, type Stats } from "node:fs";
import { access, lstat, open, readFile, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, join, sep } from "node:path";
import { HttpError, type Ctx } from "../core/context.ts";
import { realpathOr, runGit } from "../board/git.ts";
import { flowForScreen, screenOwners } from "../board/owners.ts";
import { sourceFile } from "../board/scope.ts";
import type { Author, CodeConflict, CodeFile, CodeHit, CodeLanguage, CodeLocation, CodePrecision, CodeSaved, Id, Page, Project, Run, RunStatus, Task, WorkCheckout } from "../shared/types.ts";
import { inCheckout, requireWritable, workTree } from "./checkout.ts";
import { BINARY_SNIFF_BYTES, insideOrThrow, MAX_FILE_BYTES, readCapped, safePath, where } from "./gitpanel.ts";
import { gitSettings, lastLine } from "./gitwork.ts";

/** Definitions find answers at most. */
export const MAX_FIND_HITS = 20;
/** A definition of the name this close to the map's line wins over one further away. */
export const DEFINITION_WINDOW = 60;
/** How far from an approximate line a `<Name` is looked for. */
export const JSX_WINDOW = 40;
const MAX_HIT_TEXT = 240;
/** A component (or function) name: what find greps for, never a pattern. */
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
/** What locate's `name` may be: an identifier, a member tag (`Foo.Bar`) or a custom element (`my-card`). */
const TAG_NAME = /^[A-Za-z_$][\w$]*(?:[.:-][\w$]+)*$/;
const HASH = /^[0-9a-f]{64}$/;
/** A run in these states has recorded (or is about to record) its git state: a save now taints it. */
const TAINTING: readonly RunStatus[] = ["preparing", "running"];
/** git grep runs with pathspec magic (the node_modules exclude) whatever the daemon's environment says. */
const MAGIC_PATHSPECS = { GIT_LITERAL_PATHSPECS: "0" };

const LANGUAGES: Record<string, CodeLanguage> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "jsx",
  ".css": "css",
  ".pcss": "css",
  ".scss": "scss",
  ".sass": "scss",
  ".less": "less",
  ".json": "json",
  ".jsonc": "json",
  ".json5": "json",
  ".html": "html",
  ".htm": "html",
  ".xml": "xml",
  ".svg": "xml",
  ".plist": "xml",
  ".vue": "vue",
  ".svelte": "svelte",
  ".md": "markdown",
  ".markdown": "markdown",
  ".mdx": "mdx",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".sh": "shell",
  ".bash": "shell",
  ".zsh": "shell",
  ".py": "python",
  ".rb": "ruby",
  ".go": "go",
  ".rs": "rust",
  ".swift": "swift",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".java": "java",
  ".sql": "sql",
  ".graphql": "graphql",
  ".gql": "graphql",
};
const NAMED_LANGUAGES: Record<string, CodeLanguage> = { ".babelrc": "json", ".eslintrc": "json", ".prettierrc": "json", Dockerfile: "shell", Makefile: "shell", ".env": "shell" };

// ------------------------------------------------------------------ read

/** A file of the page's checkout as it is on disk (a page without a checkout: at its head), with its hash and whether it may be saved. */
export async function readCode(ctx: Ctx, project: Project, page: Page, path: string): Promise<CodeFile> {
  const rel = codePath(path);
  const wc = await workTree(ctx, project, page);
  const file = await readBytes(ctx, project, page, wc, rel);
  const binary = isBinary(file.bytes);
  const truncated = file.size > MAX_FILE_BYTES;
  const symlink = wc.path ? await symlinkOnPath(wc.path, rel) : null;
  let reason: string | null = null;
  if (!wc.writable) reason = wc.reason ?? `The ${wc.label} is read-only here.`;
  else if (binary) reason = "This is a binary file: the code viewer does not change it.";
  else if (truncated) reason = `This file is over ${MAX_FILE_BYTES / 1024} KB: change it in your editor.`;
  else if (symlink) reason = `${symlink} is a symlink: open the file it points to.`;
  return {
    path: rel,
    content: binary ? "" : file.bytes.toString("utf8"),
    hash: sha256(file.bytes),
    size: file.size,
    binary,
    truncated,
    exists: true,
    writable: reason === null,
    reason,
    language: languageOf(rel),
    checkout: { kind: wc.kind, label: wc.label },
  };
}

/** The file's first 512 KB and its size: from the checkout's working tree (inside it, through symlinks that stay inside), else at the page's head. */
async function readBytes(ctx: Ctx, project: Project, page: Page, wc: WorkCheckout, rel: string): Promise<{ bytes: Buffer; size: number }> {
  if (!wc.path) return readAtHead(ctx, project, page, rel);
  return readIn(wc.path, wc.label, rel);
}

/** The file's first 512 KB and its size, read from the working tree of the checkout at `root`. */
async function readIn(root: string, label: string, rel: string): Promise<{ bytes: Buffer; size: number }> {
  const real = insideOrThrow(root, join(root, rel));
  refuseGitDir(rel, root, await gitDirs(root), real);
  const st = await stat(real).catch(() => null);
  if (!st) throw new HttpError(404, `No file ${rel} in the ${label}.`, "not_found");
  if (!st.isFile()) throw new HttpError(400, `${rel} is not a file.`, "not_a_file");
  const handle = await open(real, "r");
  try {
    const buffer = Buffer.alloc(Math.min(st.size, MAX_FILE_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return { bytes: buffer.subarray(0, bytesRead), size: st.size };
  } finally {
    await handle.close();
  }
}

/**
 * A file of a thread's own worktree, read-only (the board's checkout is never shown by mistake): 409 no_checkout when
 * the thread has no worktree (or it is gone). Never writable: the viewer hides Save.
 */
export async function readTaskCode(task: Pick<Task, "number" | "worktreePath">, path: string): Promise<CodeFile> {
  const rel = codePath(path);
  const root = task.worktreePath;
  if (!root || !(await stat(root).catch(() => null))?.isDirectory()) throw new HttpError(409, `Thread #${task.number} has no worktree to read.`, "no_checkout");
  const label = `thread #${task.number}'s worktree`;
  const file = await readIn(realpathOr(root), label, rel);
  const binary = isBinary(file.bytes);
  return {
    path: rel,
    content: binary ? "" : file.bytes.toString("utf8"),
    hash: sha256(file.bytes),
    size: file.size,
    binary,
    truncated: file.size > MAX_FILE_BYTES,
    exists: true,
    writable: false,
    reason: `This is thread #${task.number}'s worktree: read-only here.`,
    language: languageOf(rel),
    checkout: { kind: "task", label: `Thread #${task.number}'s worktree` },
  };
}

/** A page without a checkout reads the ref it is on (its PR's head, its branch), as the file explorer does. */
async function readAtHead(ctx: Ctx, project: Project, page: Page, rel: string): Promise<{ bytes: Buffer; size: number }> {
  const w = await where(ctx, project, page);
  if (!w.ref) throw new HttpError(409, "This page has no code to read yet.", "no_head");
  const object = `${w.ref}:${rel}`;
  const type = await runGit(project.root, ["cat-file", "-t", object]);
  if (type.code !== 0) throw new HttpError(404, `No file ${rel} at ${shortRef(w.ref)}.`, "not_found");
  if (type.stdout.trim() !== "blob") throw new HttpError(400, `${rel} is not a file.`, "not_a_file");
  const size = await runGit(project.root, ["cat-file", "-s", object]);
  if (size.code !== 0) throw new HttpError(409, `git cat-file failed: ${lastLine(size.stderr)}`, "git_failed");
  return { bytes: (await readCapped(project.root, ["cat-file", "blob", object], MAX_FILE_BYTES)).bytes, size: Number(size.stdout.trim()) };
}

// ------------------------------------------------------------------ save

/** What a save sends: the hash it read the file with (null: a new file), and force to overwrite whatever is there. */
export interface CodeSaveInput {
  path: string;
  content: string;
  base: string | null;
  force?: boolean;
}

/**
 * Write the file compare-and-swap (see the header), then tell which screens it touches and, with settings
 * git.recaptureOnSave, queue their capture requested by `by`. 409 read_only_checkout / no_checkout outside the
 * main checkout and the owner's own worktrees; 409 file_changed (details: CodeConflict) or file_exists without force.
 */
export async function saveCode(ctx: Ctx, project: Project, page: Page, input: CodeSaveInput, by: Author): Promise<CodeSaved> {
  if (typeof input.content !== "string") throw new HttpError(400, "content must be the file's text.", "invalid_body");
  if (input.base !== null && (typeof input.base !== "string" || !HASH.test(input.base))) throw new HttpError(400, "base must be the hash the file was read with, or null for a new file.", "invalid_body");
  const bytes = Buffer.from(input.content, "utf8");
  if (bytes.length > MAX_FILE_BYTES) throw new HttpError(413, `The code viewer saves files of at most ${MAX_FILE_BYTES / 1024} KB: change this one in your editor.`, "too_large");
  const rel = codePath(input.path);
  const wc = await workTree(ctx, project, page);
  const root = requireWritable(wc);
  const force = input.force === true;
  const created = await inCheckout(root, async () => {
    const target = await writeTarget(root, rel);
    const current = target.stat;
    if (current && input.base === null && !force) throw new HttpError(409, `${rel} exists already: open it to change it.`, "file_exists");
    if (current) {
      if (current.size > MAX_FILE_BYTES) throw new HttpError(400, `${rel} is over ${MAX_FILE_BYTES / 1024} KB: change it in your editor.`, "not_editable");
      const before = await readFile(target.file);
      if (isBinary(before)) throw new HttpError(400, `${rel} is a binary file: the code viewer does not change it.`, "not_editable");
      if (!force && input.base !== null && sha256(before) !== input.base) throw fileChanged(sha256(before));
      if (!(await access(target.file, constants.W_OK).then(() => true, () => false))) throw new HttpError(409, `${rel} is read-only on disk: make it writable first.`, "read_only_file");
    } else if (input.base !== null && !force) {
      throw fileChanged(null);
    }
    await writeAtomic(target.file, bytes, current ? current.mode & 0o7777 : null).catch((error: NodeJS.ErrnoException) => {
      throw new HttpError(409, `Could not write ${rel}: ${error.code ?? error.message}. Check the folder's permissions and the disk.`, "write_failed");
    });
    return !current;
  });
  if (wc.kind === "main") ctx.services.board?.invalidateState?.(project.id);
  const scope = scopeOf(ctx, project, rel);
  const tainting = capturing(ctx, project, root);
  const recapture = gitSettings(ctx).recaptureOnSave && scope.screens.length ? await recaptureScreens(ctx, project, page, wc, root, scope.screens, by) : { runIds: [], error: null };
  ctx.log.info(`code: saved ${rel} in the ${wc.label}`, { project: project.slug, screens: scope.screens.length, precision: scope.precision, runs: recapture.runIds.length, tainting });
  return { path: rel, hash: sha256(bytes), size: bytes.length, created, screens: scope.screens, precision: scope.precision, runIds: recapture.runIds, recaptureError: recapture.error, tainting };
}

function fileChanged(hash: string | null): HttpError {
  const details: CodeConflict = { hash };
  return new HttpError(409, hash ? "The file changed on disk since you opened it." : "The file is gone from disk since you opened it.", "file_changed", { ...details });
}

/**
 * Where a save writes: every existing part of the path a real folder (the file a regular one), none a symlink, the
 * folder there already, its real path inside the checkout and not inside the checkout's git dir.
 */
async function writeTarget(root: string, rel: string): Promise<{ file: string; stat: Stats | null }> {
  const parts = rel.split("/");
  let at = root;
  let found: Stats | null = null;
  for (let i = 0; i < parts.length; i++) {
    at = join(at, parts[i]);
    const shown = parts.slice(0, i + 1).join("/");
    const last = i === parts.length - 1;
    const st = await lstat(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!st) {
      if (!last) throw new HttpError(400, `The folder ${shown} does not exist: create it first.`, "no_folder");
      break;
    }
    if (st.isSymbolicLink()) throw new HttpError(400, `${shown} is a symlink: vibeboard does not write through it. Change the file it points to.`, "symlink");
    if (!last && !st.isDirectory()) throw new HttpError(400, `${shown} is not a folder.`, "not_a_folder");
    if (last && !st.isFile()) throw new HttpError(400, `${rel} is not a file.`, "not_a_file");
    if (last) found = st;
  }
  // Native real paths: the names as they are on disk, so a save never renames a file's case (or Unicode form) on macOS.
  const top = nativeReal(root);
  const folder = nativeReal(dirname(join(root, rel)));
  if (folder !== top && !folder.startsWith(`${top}${sep}`)) throw new HttpError(400, `${rel} leads outside the checkout.`, "outside_checkout");
  refuseGitDir(rel, root, await gitDirs(root), folder);
  const file = found ? nativeReal(join(root, rel)) : join(folder, basename(rel));
  if (dirname(file) !== folder) throw new HttpError(400, `${rel} leads outside the checkout.`, "outside_checkout");
  return { file, stat: found };
}

/** Write `bytes` to a temp file beside `file` (mode kept: `mode`, else the umask's default) and rename it over `file`; the temp file never stays. */
async function writeAtomic(file: string, bytes: Buffer, mode: number | null): Promise<void> {
  const name = Array.from(basename(file)).slice(0, 80).join("");
  const temp = join(dirname(file), `.${name}.vibeboard-${randomBytes(6).toString("hex")}.tmp`);
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode ?? 0o666);
    await handle.writeFile(bytes);
    // open's mode goes through the umask: the old file's mode is set as it was.
    if (mode !== null) await handle.chmod(mode);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, file);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** The screens a change to `rel` touches, "none" when scopeFor finds nothing (or the board cannot tell). */
function scopeOf(ctx: Ctx, project: Project, rel: string): { screens: string[]; precision: CodePrecision } {
  try {
    const scope = ctx.services.board?.scopeFor(project.id, [rel]);
    if (scope?.screens.length) return { screens: scope.screens, precision: scope.precision };
  } catch (error) {
    ctx.log.debug("code: could not tell which screens a file touches", { error: (error as Error).message });
  }
  return { screens: [], precision: "none" };
}

/** A capture (not an open session or a warm-up) has recorded or is recording the checkout's git state: a save now taints its shots. */
function capturing(ctx: Ctx, project: Project, root: string): boolean {
  try {
    const runs = ctx.services.runner?.runs(project.id, { active: true, limit: 500 }) ?? [];
    return runs.some((r) => TAINTING.includes(r.status) && r.trigger !== "open" && r.trigger !== "warm" && realpathOr(r.checkout) === realpathOr(root));
  } catch {
    return false;
  }
}

/**
 * Queue the capture of `screens` (trigger "edit", manual priority): the main checkout's as new versions, a worktree
 * page's as its page shots. Screens no runnable flow takes are left out; when an edit capture of this checkout is still
 * queued with every flow needed, it takes this save too and nothing new is queued. A refusal is an error to show.
 */
async function recaptureScreens(ctx: Ctx, project: Project, page: Page, wc: WorkCheckout, root: string, screens: string[], by: Author): Promise<{ runIds: Id[]; error: string | null }> {
  const runner = ctx.services.runner;
  if (!runner) return { runIds: [], error: "Captures are not available in this daemon." };
  try {
    const flows = (ctx.services.board?.flows(project.id) ?? []).filter((f) => !f.removedAt && !f.quarantined);
    const owners = screenOwners(ctx.db, project.id);
    // The flow capture runs for the screen (runner selectFlows): its owner when it can run.
    const taker = (id: string) => flowForScreen(flows.filter((f) => f.screenIds.includes(id)), id, owners.get(id))?.id ?? null;
    const runnable = screens.filter((id) => taker(id) !== null);
    if (!runnable.length) return { runIds: [], error: "No flow that is not quarantined takes these screens: capture them from the board." };
    const pageId = wc.kind === "worktree" ? page.id : null;
    const needed = new Set(runnable.map((id) => taker(id) as string));
    const queued = runner.runs(project.id, { active: true, limit: 500 }).filter((r: Run) => r.status === "queued" && r.trigger === "edit" && (r.pageId ?? null) === pageId && realpathOr(r.checkout) === realpathOr(root));
    if (queued.length && [...needed].every((id) => queued.some((r) => r.flowIds.includes(id)))) return { runIds: queued.filter((r) => r.flowIds.some((id) => needed.has(id))).map((r) => r.id), error: null };
    const from = pageId ? { pageId, flowsFrom: "base" as const } : { checkout: root };
    const runs = await runner.capture({ projectId: project.id, screenIds: runnable, trigger: "edit", priority: "manual", requestedBy: by, ...from });
    return { runIds: runs.map((r) => r.id), error: null };
  } catch (error) {
    ctx.log.warn("code: could not recapture the screens a saved file touches", { project: project.slug, error: (error as Error).message });
    return { runIds: [], error: (error as Error).message };
  }
}

// ------------------------------------------------------------------ find

/**
 * Definitions of the component `name` in the page's checkout (untracked files included, node_modules left out; a page
 * without a checkout: at its head): `function Name`, `class Name`, `const Name`, then re-exports; .tsx/.jsx first, then
 * .ts/.js. At most 20. 400 invalid_name unless `name` is an identifier.
 */
export async function findComponent(ctx: Ctx, project: Project, page: Page, name: string): Promise<CodeHit[]> {
  if (typeof name !== "string" || !IDENTIFIER.test(name)) throw new HttpError(400, "name must be a component name: letters, digits, _ and $, not starting with a digit.", "invalid_name");
  const wc = await workTree(ctx, project, page);
  let cwd = wc.path;
  let rev: string | null = null;
  if (!cwd) {
    const w = await where(ctx, project, page);
    if (!w.ref) throw new HttpError(409, "This page has no code to search yet.", "no_head");
    cwd = project.root;
    rev = w.ref;
  }
  const r = await runGit(cwd, ["-c", "grep.column=false", "grep", "-n", "-I", "-z", "--no-color", "-w", "-E", ...grepPatterns(name).flatMap((p) => ["-e", p]), ...(rev ? [rev] : ["--untracked"]), "--", ".", ":(exclude,glob)**/node_modules/**"], { env: MAGIC_PATHSPECS });
  // 1: nothing found.
  if (r.code === 1) return [];
  if (r.code !== 0) throw new HttpError(409, `git grep failed: ${lastLine(r.stderr) || `exit ${r.code}`}`, "git_failed");
  return rankHits(parseGrep(r.stdout, rev, name)).slice(0, MAX_FIND_HITS);
}

/** git grep -E patterns (with -w) for a definition or re-export of `name`. */
export function grepPatterns(name: string): string[] {
  const n = name.replace(/\$/g, "\\$");
  return [`(function|class|const|let|var)[[:space:]]+${n}`, `function[[:space:]]*\\*[[:space:]]*${n}`, `export[[:space:]]+default[[:space:]]+${n}`, `export[[:space:]]*\\{[^}]*${n}`];
}

/** `git grep -n -z` output (`path\0line\0text` per line; at a revision `rev:path`) as hits of `name`, each with its kind. */
export function parseGrep(stdout: string, rev: string | null, name: string): CodeHit[] {
  const hits: CodeHit[] = [];
  for (const record of stdout.split("\n")) {
    const [rawPath, line, ...rest] = record.split("\0");
    if (!rawPath || !line || !rest.length || !/^\d+$/.test(line)) continue;
    const path = rev && rawPath.startsWith(`${rev}:`) ? rawPath.slice(rev.length + 1) : rawPath;
    const text = rest.join("\0").trim();
    const kind = definitionKind(text, name);
    if (kind) hits.push({ path, line: Number(line), text: text.length > MAX_HIT_TEXT ? `${text.slice(0, MAX_HIT_TEXT - 1)}…` : text, kind });
  }
  return hits;
}

/** What a line does with `name`: defines it (function, class, const/let/var), re-exports it (export), or neither (null). */
export function definitionKind(text: string, name: string): CodeHit["kind"] | null {
  const id = escapeRegExp(name);
  const end = "(?![\\w$])";
  if (new RegExp(`(?:^|[^\\w$.])function(?:\\s*\\*\\s*|\\s+)${id}${end}`).test(text)) return "function";
  if (new RegExp(`(?:^|[^\\w$.])class\\s+${id}${end}`).test(text)) return "class";
  if (new RegExp(`(?:^|[^\\w$.])(?:const|let|var)\\s+${id}${end}`).test(text)) return "const";
  if (new RegExp(`(?:^|[^\\w$.])export\\s+default\\s+${id}${end}`).test(text) || new RegExp(`(?:^|[^\\w$.])export\\s*\\{[^}]*(?<![\\w$])${id}${end}`).test(text)) return "export";
  return null;
}

/** .tsx/.jsx first, then .ts/.js, then the rest, declaration files (.d.ts) last; definitions before re-exports; then by path and line. */
export function rankHits(hits: CodeHit[]): CodeHit[] {
  const fileRank = (path: string) => (/\.[jt]sx$/.test(path) ? 0 : /\.d\.[cm]?ts$/.test(path) ? 3 : /\.[cm]?[jt]s$/.test(path) ? 1 : 2);
  const kindRank = (kind: CodeHit["kind"]) => (kind === "export" ? 2 : kind === "const" ? 1 : 0);
  return [...hits].sort((a, b) => fileRank(a.path) - fileRank(b.path) || kindRank(a.kind) - kindRank(b.kind) || a.path.localeCompare(b.path) || a.line - b.line);
}

// ------------------------------------------------------------------ locate

/** A map site to open: its path (an element map's source as stored), line, the component or tag at it, and whether the line is approximate. */
export interface CodeLocateInput {
  path: string;
  line?: number | null;
  name?: string | null;
  approx?: boolean;
}

/**
 * An element map's site refined for opening: the path as a file of the page's checkout (map sources normalized as
 * scopeFor does; a monorepo prefix found by suffix), then the line (locateIn). 404 not_found when no such file.
 */
export async function locateCode(ctx: Ctx, project: Project, page: Page, input: CodeLocateInput): Promise<CodeLocation> {
  const name = input.name ?? null;
  if (name !== null && (typeof name !== "string" || !TAG_NAME.test(name))) throw new HttpError(400, "name must be a component or tag name.", "invalid_name");
  if (input.line !== undefined && input.line !== null && (!Number.isInteger(input.line) || input.line < 1)) throw new HttpError(400, "line must be a line number (1 or more).", "invalid_line");
  const wc = await workTree(ctx, project, page);
  const root = wc.path ?? realpathOr(project.root);
  const source = typeof input.path === "string" ? input.path : "";
  const line = input.line ?? lineOfSource(source) ?? 1;
  let rel = codePath(repoPath(source, [root, realpathOr(project.root)]));
  let file: { bytes: Buffer; size: number };
  try {
    file = await readBytes(ctx, project, page, wc, rel);
  } catch (error) {
    const found = error instanceof HttpError && error.code === "not_found" && wc.path ? await bySuffix(wc.path, rel) : null;
    if (!found) throw error;
    rel = found;
    file = await readBytes(ctx, project, page, wc, rel);
  }
  if (isBinary(file.bytes)) return { path: rel, line: 1, exact: false };
  return { path: rel, ...locateIn(file.bytes.toString("utf8"), { line, name, approx: input.approx === true }) };
}

/** The line a map source ends with ("src/a.tsx:12:5" → 12); null without one. */
export function lineOfSource(source: string): number | null {
  const m = /:(\d+)(?::\d+)?$/.exec(source.trim().replace(/[?#].*$/, ""));
  const n = m ? Number(m[1]) : 0;
  return n >= 1 ? n : null;
}

/** A map source as a path relative to the first of `roots` it is inside (sourceFile); left as it is otherwise (safePath refuses it then). */
export function repoPath(source: string, roots: string[]): string {
  let last = source;
  for (const root of roots) {
    last = sourceFile(source, root) ?? "";
    if (!last.startsWith("/")) return last;
  }
  return last;
}

/** The one tracked or untracked file of the checkout whose path ends with `/<rel>` (a map path missing a monorepo prefix); null when none or several. */
async function bySuffix(root: string, rel: string): Promise<string | null> {
  const glob = `:(glob)**/${rel.replace(/[\\*?[\]]/g, "\\$&")}`;
  const r = await runGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", glob, ":(exclude,glob)**/node_modules/**"], { env: MAGIC_PATHSPECS });
  if (r.code !== 0) return null;
  const found = [...new Set(r.stdout.split("\0").filter((p) => p && p !== rel && p.endsWith(`/${rel}`)))];
  return found.length === 1 ? found[0] : null;
}

/**
 * The line to open in `text`: with `approx` and a `name`, the nearest `<name` within ±40 lines; with a `name`, the
 * nearest definition of it (within ±60 lines first, else anywhere in the file). exact: one was found, or nothing was
 * asked to be refined; else the given line (within the file), unconfirmed.
 */
export function locateIn(text: string, at: { line: number; name?: string | null; approx?: boolean }): { line: number; exact: boolean } {
  const lines = text.split(/\r\n|\r|\n/);
  const line = Math.min(Math.max(1, Math.floor(at.line) || 1), lines.length);
  const name = at.name || null;
  if (name && at.approx) {
    const jsx = jsxLine(lines, name, line, JSX_WINDOW);
    if (jsx !== null) return { line: jsx, exact: true };
  }
  if (name && IDENTIFIER.test(name)) {
    const def = definitionLine(lines, name, line, DEFINITION_WINDOW);
    if (def !== null) return { line: def, exact: true };
  }
  return { line, exact: !name && !at.approx };
}

/** The 1-based line of the definition of `name` nearest `near` (within `window` lines first, else anywhere); null when there is none. */
export function definitionLine(lines: string[], name: string, near: number, window = DEFINITION_WINDOW): number | null {
  const id = escapeRegExp(name);
  const definition = new RegExp(`(?:^|[^\\w$.])(?:function(?:\\s*\\*\\s*|\\s+)${id}|class\\s+${id}|(?:const|let|var)\\s+${id})(?![\\w$])`);
  return nearest(lines, (l) => definition.test(l), near, Infinity, window);
}

/** The 1-based line of the `<name` (a JSX element of that component or tag) nearest `near` within `window` lines; null when there is none. */
export function jsxLine(lines: string[], name: string, near: number, window = JSX_WINDOW): number | null {
  const tag = new RegExp(`<${escapeRegExp(name)}(?![\\w$.:-])`);
  return nearest(lines, (l) => tag.test(l), near, window);
}

/** The matching line nearest `near` (the one above on a tie) within `max` lines, preferring one within `prefer`. */
function nearest(lines: string[], matches: (line: string) => boolean, near: number, max: number, prefer = max): number | null {
  let best: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (!matches(lines[i])) continue;
    const n = i + 1;
    const d = Math.abs(n - near);
    if (d > max) continue;
    if (best === null) best = n;
    else {
      const bd = Math.abs(best - near);
      const inside = d <= prefer;
      const bestInside = bd <= prefer;
      if ((inside && !bestInside) || (inside === bestInside && d < bd)) best = n;
    }
  }
  return best;
}

// ------------------------------------------------------------------ helpers

/** The code viewer's language hint for a path, from its extension (or its name: Dockerfile, .env…). */
export function languageOf(path: string): CodeLanguage {
  const name = basename(path);
  if (NAMED_LANGUAGES[name]) return NAMED_LANGUAGES[name];
  if (name.startsWith(".env")) return "shell";
  return LANGUAGES[extname(name).toLowerCase()] ?? "plain";
}

/**
 * True for a path part that is, or that a file system may fold onto, `.git`: any case, Unicode-compatible forms,
 * ignorable code points (HFS+), trailing dots and spaces, and the 8.3 name `git~1` (NTFS), as git itself refuses.
 */
export function isGitName(part: string): boolean {
  const folded = part
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toLowerCase()
    .replace(/[. ]+$/, "");
  return folded === ".git" || folded === "git~1";
}

/** safePath, and nothing named like .git anywhere on the path (400 invalid_path). */
export function codePath(input: unknown): string {
  const rel = safePath(typeof input === "string" ? input : null);
  if (rel.split("/").some(isGitName)) throw new HttpError(400, "vibeboard does not read or write inside .git.", "invalid_path");
  return rel;
}

/** The checkout's git dir and common dir (absolute), for the inode check; [] when git cannot say. */
async function gitDirs(root: string): Promise<string[]> {
  const r = await runGit(root, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  return r.code === 0 ? [...new Set(r.stdout.split("\n").map((l) => l.trim()).filter(Boolean))] : [];
}

/**
 * 400 invalid_path when `path` (a real path in the checkout) is one of the git dirs or inside one: the same inode as
 * it, or as a folder between it and the checkout (found by inode too), whatever the names (case, Unicode) say.
 */
function refuseGitDir(rel: string, root: string, dirs: string[], path: string): void {
  const ids = new Set(dirs.map(inodeOf).filter((id): id is string => id !== null));
  if (!ids.size) return;
  const top = inodeOf(root);
  for (let at = path; ; at = dirname(at)) {
    const id = inodeOf(at);
    if (id && ids.has(id)) throw new HttpError(400, `${rel} is inside the repository's .git: vibeboard does not read or write there.`, "invalid_path");
    if (id === top || dirname(at) === at) break;
  }
}

/** The real path as the file system spells it (realpath(3): on macOS, the on-disk case); the path resolved when it is missing. */
function nativeReal(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return realpathOr(path);
  }
}

function inodeOf(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

/** The first part of `rel` (from the checkout down) that is a symlink, as a repo path; null when none is. */
async function symlinkOnPath(root: string, rel: string): Promise<string | null> {
  const parts = rel.split("/");
  let at = root;
  for (let i = 0; i < parts.length; i++) {
    at = join(at, parts[i]);
    const st = await lstat(at).catch(() => null);
    if (!st) return null;
    if (st.isSymbolicLink()) return parts.slice(0, i + 1).join("/");
  }
  return null;
}

function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function shortRef(ref: string): string {
  return ref.replace(/^refs\/(heads|remotes)\//, "");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
