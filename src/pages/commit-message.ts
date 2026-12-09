// The Git panel's commit message suggestion (docs/plans/git-and-code.md, "The commit message suggestion is
// deterministic"): a subject from the screens and files staged, in the repo's conventional-commit style when at
// least half of its recent subjects use one, and a body listing the screens and the files. Pure: no git, no LLM,
// so the same staged change always suggests the same message.
//
// The conventional type, first rule that holds: only tests → test · only docs → docs · the branch is named after a
// type (fix/…, feat/…, feature/…, chore/…) → that type · only build or config files → chore · a non-test file was
// added → feat · otherwise fix. A scope is added only when most of the recent conventional subjects carry one: the
// innermost folder the staged files share that is not a generic one (src, lib, app, packages…).
import type { FileChangeKind } from "../shared/types.ts";

export interface CommitMessageInput {
  /** The staged files. */
  files: { path: string; kind: FileChangeKind }[];
  /** Titles (else ids) of the screens the staged files make stale, in board order. */
  screens: string[];
  /** The branch's latest commit subjects, newest first (merges left out). */
  recent: string[];
  /** null when HEAD is detached. */
  branch: string | null;
}

export const MAX_SUBJECT = 72;
const BODY_WIDTH = 72;
const LISTED_NAMES = 3;
const BODY_SCREENS = 20;
const BODY_FILES = 50;

const CONVENTIONAL = /^([a-z]+)(\(([^()\n]+)\))?!?: \S/;
const TYPES = new Set(["feat", "fix", "docs", "test", "chore", "refactor", "perf", "build", "ci", "style"]);
const BRANCH_TYPES: Record<string, string> = { feature: "feat", features: "feat", bugfix: "fix", hotfix: "fix", bug: "fix", tests: "test", doc: "docs" };
const GENERIC_DIRS = new Set(["src", "lib", "libs", "app", "apps", "packages", "package", "source", "sources", "web", "client", "server", "test", "tests", "spec", "specs", "code", "pkg", "internal", "main", "java", "kotlin", "js", "ts"]);
const LETTERS: Record<FileChangeKind, string> = { added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "A" };

/** A subject (at most 72 characters) and a body for the staged files; both "" when nothing is staged. */
export function suggestCommitMessage(input: CommitMessageInput): { subject: string; body: string } {
  const files = input.files.filter((f) => f.path);
  if (!files.length) return { subject: "", body: "" };
  const screens = unique(input.screens.filter(Boolean));
  const style = conventionalStyle(input.recent);
  const prefix = style ? `${commitType(files, input.branch)}${style.scoped ? scopeOf(files) : ""}: ` : "";
  const subject = fitSubject(prefix, files, screens, !!style);
  return { subject, body: bodyOf(files, screens) };
}

// ------------------------------------------------------------------ style

/** Conventional when at least half of the recent subjects are `type(scope)?: …`; scoped when most of those carry a scope. */
export function conventionalStyle(recent: string[]): { scoped: boolean } | null {
  const subjects = recent.map((s) => s.trim()).filter(Boolean);
  if (!subjects.length) return null;
  const matches = subjects.map((s) => CONVENTIONAL.exec(s)).filter((m): m is RegExpExecArray => m !== null);
  if (matches.length * 2 < subjects.length) return null;
  return { scoped: matches.filter((m) => m[3]).length * 2 > matches.length };
}

/** The conventional type of a change (the rules in the header). */
export function commitType(files: { path: string; kind: FileChangeKind }[], branch: string | null): string {
  if (files.every((f) => isTest(f.path))) return "test";
  if (files.every((f) => isDocs(f.path))) return "docs";
  const named = /^([a-z]+)[/_-]/i.exec(branch ?? "")?.[1]?.toLowerCase();
  const fromBranch = named ? (BRANCH_TYPES[named] ?? named) : null;
  if (fromBranch && TYPES.has(fromBranch)) return fromBranch;
  if (files.every((f) => isChore(f.path))) return "chore";
  if (files.some((f) => f.kind === "added" && !isTest(f.path))) return "feat";
  return "fix";
}

/** "(pages)": the innermost shared folder that is not generic; "" when the files share none. */
function scopeOf(files: { path: string }[]): string {
  const dirs = files.map((f) => f.path.split("/").slice(0, -1));
  let common = dirs[0];
  for (const d of dirs.slice(1)) {
    let i = 0;
    while (i < common.length && i < d.length && common[i] === d[i]) i++;
    common = common.slice(0, i);
  }
  const scope = [...common].reverse().find((seg) => !GENERIC_DIRS.has(seg.toLowerCase()) && !seg.startsWith("."));
  return scope ? `(${scope})` : "";
}

export function isTest(path: string): boolean {
  const name = basename(path);
  return /(^|\/)(__tests__|__mocks__|tests?|specs?|e2e|cypress|playwright)\//i.test(path) || /\.(test|spec|e2e)\.[^.]+$/i.test(name) || /_test\.(go|py|rb|exs?)$/i.test(name) || /^test_.+\.py$/i.test(name);
}

export function isDocs(path: string): boolean {
  const name = basename(path);
  return /\.(md|mdx|markdown|rst|adoc)$/i.test(name) || /(^|\/)docs?\//i.test(path) || /^(README|CHANGELOG|CONTRIBUTING|LICENSE|NOTICE|AUTHORS)(\.|$)/i.test(name);
}

export function isChore(path: string): boolean {
  const name = basename(path);
  if (/^\.(github|gitlab|circleci|husky|vscode|devcontainer)\//.test(path)) return true;
  return (
    /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|go\.sum|composer\.lock|Dockerfile|docker-compose\.ya?ml|Makefile|\.gitignore|\.gitattributes|\.npmrc|\.nvmrc|\.node-version|\.tool-versions|\.editorconfig|\.dockerignore|\.env\.example)$/.test(name) ||
    /^(tsconfig|jsconfig)(\.[\w-]+)?\.json$/.test(name) ||
    /^\.(prettier|eslint|stylelint|babel|swc)rc(\.\w+)?$/.test(name) ||
    /\.config\.(js|cjs|mjs|ts|cts|mts|json)$/.test(name)
  );
}

// ------------------------------------------------------------------ subject

/** "Update Checkout and Cart screens" (or the file names), as many names as fit in 72 characters. */
function fitSubject(prefix: string, files: { path: string; kind: FileChangeKind }[], screens: string[], lower: boolean): string {
  const onScreens = screens.length > 0;
  const names = onScreens ? screens : unique(files.map((f) => basename(f.path)));
  const verb = onScreens ? "Update" : files.every((f) => f.kind === "added") ? "Add" : files.every((f) => f.kind === "deleted") ? "Remove" : "Update";
  const noun = onScreens ? "screen" : "file";
  const head = `${prefix}${lower ? verb.toLowerCase() : verb} `;
  for (let shown = Math.min(LISTED_NAMES, names.length); shown >= 1; shown--) {
    const text = `${head}${listNames(names, shown, onScreens ? noun : null)}`;
    if (text.length <= MAX_SUBJECT) return text;
  }
  if (names.length > 1) {
    const counted = `${head}${names.length} ${noun}s`;
    if (counted.length <= MAX_SUBJECT) return counted;
  }
  const text = `${head}${listNames(names, 1, onScreens ? noun : null)}`;
  return `${text.slice(0, MAX_SUBJECT - 1).trimEnd()}…`;
}

/**
 * "A", "A and B", "A, B and C", "A, B, C and 2 more" (+ " screen"/" screens" with a noun); past `shown` names the
 * rest are counted. Files: "a.ts, b.ts, c.ts and 2 more files".
 */
function listNames(names: string[], shown: number, noun: string | null): string {
  const listed = names.slice(0, shown);
  const rest = names.length - listed.length;
  const words = rest > 0 ? `${listed.join(", ")} and ${rest} more` : listed.length > 1 ? `${listed.slice(0, -1).join(", ")} and ${listed.at(-1)}` : listed[0];
  if (noun) return `${words} ${names.length === 1 ? noun : `${noun}s`}`;
  return rest > 0 ? `${words} files` : words;
}

// ------------------------------------------------------------------ body

/** "Screens: …" (wrapped at 72) and one line per file with its kind letter ("M src/app.ts"). */
function bodyOf(files: { path: string; kind: FileChangeKind }[], screens: string[]): string {
  const parts: string[] = [];
  if (screens.length) {
    const listed = screens.slice(0, BODY_SCREENS);
    const more = screens.length - listed.length;
    parts.push(wrap(`Screens: ${listed.join(", ")}${more > 0 ? ` and ${more} more` : ""}`, BODY_WIDTH));
  }
  const lines = files.slice(0, BODY_FILES).map((f) => `${LETTERS[f.kind]} ${f.path}`);
  if (files.length > BODY_FILES) lines.push(`… and ${files.length - BODY_FILES} more files`);
  parts.push(lines.join("\n"));
  return parts.join("\n\n");
}

/** Greedy word wrap; a word longer than the width stays whole on its own line. */
function wrap(text: string, width: number): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
