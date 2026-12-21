// Flow discovery: which flow files an app has, the screens each takes in order, the
// step that led to each screen, its steps (steps.ts), the files it runs, and the lane title.
// Maestro YAML is parsed; Playwright specs are scanned with regexes (they are code, a parse
// would need a TS toolchain).
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isMap, isSeq, LineCounter, parseAllDocuments } from "yaml";
import { ACCOUNT_ID, type AppConfig, type VibeBoardConfig } from "../shared/config.ts";
import type { FlowStep, FlowStepKind } from "../shared/types.ts";
import { titleFromId } from "../core/util.ts";
import type { DiscoveredFlow } from "../core/context.ts";
import { matchesAny, walkFiles } from "./glob.ts";
import { flowFileAt, flowIdOf, flowsFolderOf } from "./flowstore.ts";
import {
  type AddOptions,
  cleanLabel,
  importedFiles,
  isInside,
  literal,
  makeStep,
  quoted,
  rolesInFlow,
  scanPlaywrightSteps,
  STR,
  type HelperReader,
  type StepAt,
  StepList,
  subflowSignIn,
} from "./steps.ts";

export { rolesInFlow };

export interface ParsedFlow {
  /** `name:` from the Maestro config header (or the first test title of a spec). */
  name: string | null;
  /** `# vibeboard: <title>` header comment. */
  titleComment: string | null;
  watch: string[];
  screens: { name: string; via: string | null }[];
  /** Every step in order, screenshots included (shot steps carry the screenshot name, before screens.map). */
  steps: FlowStep[];
  appId: string | null;
  /** Problems found while parsing (bad YAML…). The flow is still listed. */
  errors: string[];
  /** Absolute paths of the external subflows it runs (runFlow: file), under flowsDir. */
  subflows: string[];
  /** Absolute paths of the files it runs from outside flowsDir but inside the checkout: not read, but its deps. */
  outside: string[];
}

const TITLE_COMMENT = /^\s*(?:#|\/\/)\s*vibeboard:\s*(.+?)\s*$/m;
const WATCH_COMMENT = /^\s*(?:#|\/\/)\s*vibeboard-watch:\s*(.+?)\s*$/m;
const ROLES_COMMENT = /^\s*(?:#|\/\/)\s*vibeboard-roles:\s*(.+?)\s*$/m;

/**
 * The header comments vibeboard reads from a flow: `vibeboard: <title>`, `vibeboard-watch: <globs>` and
 * `vibeboard-roles: member, admin` (the roles its screens are proposed to be captured as, decision 10 of
 * docs/plans/screen-flows-and-store.md). Role entries are lower-cased and deduped; anything that is not a role id
 * is dropped, so a typo never reaches the runner as an env name.
 */
export function headerComments(text: string): { title: string | null; watch: string[]; variantRoles: string[] } {
  const title = TITLE_COMMENT.exec(text)?.[1] ?? null;
  const list = (re: RegExp): string[] =>
    (re.exec(text)?.[1] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const variantRoles = [...new Set(list(ROLES_COMMENT).map((r) => r.toLowerCase()))].filter((r) => ACCOUNT_ID.test(r));
  return { title, watch: list(WATCH_COMMENT), variantRoles };
}

// ------------------------------------------------------------------ Maestro

export interface MaestroParseOptions {
  /** Absolute path of the flow file (resolves runFlow file references). */
  file?: string;
  /** Subflows are only read when they live under this directory. */
  flowsDir?: string;
  /** Reads a subflow; null when unreadable. Default: the file system. */
  read?: (absPath: string) => string | null;
  /** The repo-relative path of a subflow, for its steps' `file`. Default: its path under flowsDir. */
  relPath?: (absPath: string) => string;
  /** Whether a subflow outside flowsDir is in the checkout: it is not read, but editing it can change the flow. */
  within?: (absPath: string) => boolean;
}

/** A subflow file read once per parse: its text and the steps it gave (null while it is being walked: a cycle). */
type SubflowRead = { text: string | null; steps: FlowStep[] | null };

type Walker = {
  screens: { name: string; via: string | null }[];
  seen: Set<string>;
  via: string | null;
  visited: Set<string>;
  /** Subflows outside flowsDir (in the checkout), not read. */
  outside: Set<string>;
  errors: string[];
  opts: MaestroParseOptions;
  files: Map<string, SubflowRead>;
  /** The field tapped last: what the next inputText types into. */
  field: string | null;
};

/** The file being walked: its path, its repo-relative path when it is a subflow, its line index and its steps. */
type Source = { file: string | null; rel: string | null; lines: LineCounter | null; list: StepList };

export function parseMaestroFlow(text: string, opts: MaestroParseOptions = {}): ParsedFlow {
  const { title, watch } = headerComments(text);
  const root = opts.file ? resolve(opts.file) : null;
  const walker: Walker = {
    screens: [],
    seen: new Set(),
    via: null,
    visited: new Set(root ? [root] : []),
    outside: new Set(),
    errors: [],
    opts,
    files: new Map(root ? [[root, { text, steps: null }]] : []),
    field: null,
  };
  const docs = readMaestroDocs(text);
  walker.errors.push(...docs.errors);
  const src: Source = { file: root, rel: null, lines: docs.lines, list: new StepList() };
  const { header } = docs;
  if (header && Array.isArray(header.onFlowStart)) walkCommands(header.onFlowStart, walker, src, nodeAt(docs.headerNode, "onFlowStart"));
  walkCommands(docs.commands, walker, src, docs.commandsNode);
  return {
    name: typeof header?.name === "string" && header.name.trim() ? header.name.trim() : null,
    titleComment: title,
    watch,
    screens: walker.screens,
    steps: src.list.steps,
    appId: typeof header?.appId === "string" ? header.appId : null,
    errors: walker.errors,
    subflows: [...walker.visited].filter((p) => p !== root),
    outside: [...walker.outside],
  };
}

export function splitMaestroDocs(text: string): { header: Record<string, unknown> | null; commands: unknown[]; errors: string[] } {
  const { header, commands, errors } = readMaestroDocs(text);
  return { header, commands, errors };
}

/** The config header and the command list of a Maestro file, with their YAML nodes and a line index for step lines. */
function readMaestroDocs(text: string): {
  header: Record<string, unknown> | null;
  commands: unknown[];
  errors: string[];
  headerNode: unknown;
  commandsNode: unknown;
  lines: LineCounter;
} {
  const lines = new LineCounter();
  const errors: string[] = [];
  const values: { value: unknown; node: unknown }[] = [];
  for (const doc of parseAllDocuments(text, { lineCounter: lines })) {
    if (!("errors" in doc)) continue;
    for (const e of doc.errors) errors.push(e.message.split("\n")[0]);
    if (doc.errors.length) continue;
    values.push({ value: doc.toJS(), node: doc.contents });
  }
  let header: Record<string, unknown> | null = null;
  let headerNode: unknown = null;
  let commands: unknown[] = [];
  let commandsNode: unknown = null;
  for (const { value, node } of values) {
    if (Array.isArray(value)) {
      commands = value;
      commandsNode = node;
    } else if (value && typeof value === "object" && !header) {
      header = value as Record<string, unknown>;
      headerNode = node;
    }
  }
  return { header, commands, errors, headerNode, commandsNode, lines };
}

/** The value node under `key` of a YAML map node (null when it is not a map). */
function nodeAt(node: unknown, key: string): unknown {
  return isMap(node) ? node.get(key, true) : null;
}

/** The 1-based line a YAML node starts on, when known. */
function lineOf(lines: LineCounter | null, node: unknown): number | undefined {
  const range = (node as { range?: [number, number, number] } | null)?.range;
  return lines && range ? lines.linePos(range[0]).line : undefined;
}

/** `node` is the YAML sequence the commands were read from (for step lines); the commands index it item by item. */
function walkCommands(commands: unknown, w: Walker, src: Source, node: unknown): void {
  if (!Array.isArray(commands)) return;
  const items = isSeq(node) ? node.items : [];
  commands.forEach((command, i) => {
    const item = items[i];
    // A bare command (`- launchApp`, `- back`) has no arguments.
    if (typeof command === "string") return visitCommand(command, null, w, src, item, null);
    if (!command || typeof command !== "object") return;
    for (const [key, value] of Object.entries(command as Record<string, unknown>)) visitCommand(key, value, w, src, item, nodeAt(item, key));
  });
}

function visitCommand(key: string, value: unknown, w: Walker, src: Source, node: unknown, valueNode: unknown): void {
  const at: StepAt = { line: lineOf(src.lines, node), file: src.rel };
  const add = (kind: FlowStepKind, label: string, extra: Pick<FlowStep, "screenId" | "url" | "role"> = {}, opts: AddOptions = {}): void =>
    src.list.add(makeStep(kind, label, at, extra), opts);
  switch (key) {
    case "takeScreenshot": {
      const name = typeof value === "string" ? value : field(value, "path");
      if (name && !w.seen.has(name)) {
        w.seen.add(name);
        w.screens.push({ name, via: w.via });
      }
      if (name) add("shot", `Screenshot ${name}`, { screenId: name });
      return;
    }
    case "tapOn":
    case "doubleTapOn":
    case "longPressOn": {
      const label = selectorLabel(value);
      setVia(w, label);
      w.field = label ? cleanLabel(label, 120) : null;
      add("tap", w.field ? `Tap ${quoted(w.field)}` : "Tap", {}, { field: w.field });
      return;
    }
    case "assertVisible": {
      const label = selectorLabel(value);
      setVia(w, label);
      add("assert", label ? `See ${quoted(label)}` : "Check the screen");
      return;
    }
    case "inputText":
      // The arrow keeps naming the field tapped before (or takes the step's own label), never the text typed: it
      // may be a password. The text is only read for <ROLE>_EMAIL (an inline sign-in), and never kept.
      setVia(w, field(value, "label"));
      add("input", w.field ? `Type into ${quoted(w.field)}` : "Type text", {}, { typed: typeof value === "string" ? value : field(value, "text"), field: w.field });
      return;
    case "inputRandomEmail":
    case "inputRandomNumber":
    case "inputRandomPersonName":
    case "inputRandomText":
      add("input", w.field ? `Type into ${quoted(w.field)}` : "Type text");
      return;
    case "openLink": {
      setVia(w, typeof value === "string" ? value : (field(value, "label") ?? field(value, "link")));
      const link = typeof value === "string" ? value : field(value, "link");
      add("goto", link ? `Go to ${link}` : "Open a link", link ? { url: link } : {});
      return;
    }
    case "scrollUntilVisible": {
      const element = selectorLabel(value && typeof value === "object" ? (value as Record<string, unknown>).element : null);
      setVia(w, field(value, "label") ?? element);
      add("scroll", element ? `Scroll to ${quoted(element)}` : "Scroll");
      return;
    }
    case "scroll":
      add("scroll", "Scroll");
      return;
    case "waitForAnimationToEnd":
      add("wait", "Wait for animations", {}, { filler: true });
      return;
    case "extendedWaitUntil": {
      const v = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
      const shown = selectorLabel(v.visible);
      add("wait", shown ? `Wait for ${quoted(shown)}` : "Wait");
      return;
    }
    case "hideKeyboard":
      add("other", "hideKeyboard", {}, { filler: true });
      return;
    case "launchApp":
      add("launch", "Open the app");
      return;
    case "runFlow":
    case "retry": {
      if (typeof value === "string") return runSubflow(value, null, w, src, at);
      if (value && typeof value === "object") {
        const v = value as Record<string, unknown>;
        if (Array.isArray(v.commands)) walkCommands(v.commands, w, src, nodeAt(valueNode, "commands"));
        else if (typeof v.file === "string") runSubflow(v.file, v.env, w, src, at);
      }
      return;
    }
    case "repeat":
      if (value && typeof value === "object") walkCommands((value as Record<string, unknown>).commands, w, src, nodeAt(valueNode, "commands"));
      return;
    default:
      add("other", key);
      return;
  }
}

function setVia(w: Walker, label: string | null): void {
  if (label) w.via = cleanLabel(label);
}

function field(value: unknown, name: string): string | null {
  if (!value || typeof value !== "object") return null;
  const v = (value as Record<string, unknown>)[name];
  return typeof v === "string" && v.trim() ? v : null;
}

function selectorLabel(value: unknown): string | null {
  if (typeof value === "string") return value;
  return field(value, "label") ?? field(value, "text") ?? field(value, "id");
}

/** The launch helper vibeboard writes (any path ending vibeboard/launch.yaml): one "Open the app" step. */
const LAUNCH_FILE = /(?:^|[\\/])vibeboard[\\/]launch\.ya?ml$/;

/**
 * A runFlow of a file. The launch helper and a subflow that signs in are one step each (their screenshots
 * still follow as steps, so the screens they take keep their place); any other subflow's steps are inlined,
 * marked with its file. A subflow that cannot be read (outside flowsDir, missing, a cycle) is one "Run" step.
 */
function runSubflow(ref: string, env: unknown, w: Walker, src: Source, at: StepAt): void {
  const sub = followFile(ref, w, src.file);
  const stem = basename(ref.replace(/\\/g, "/")).replace(/\.ya?ml$/i, "");
  const launch = LAUNCH_FILE.test(ref);
  const role = launch ? null : subflowSignIn(stem, env, sub?.text ?? null);
  if (!launch && role === null) {
    if (sub?.steps) src.list.addAll(sub.steps);
    else src.list.add(makeStep("subflow", `Run ${stem}`, at));
    return;
  }
  src.list.add(launch ? makeStep("launch", "Open the app", at) : makeStep("sign-in", role ? `Sign in as ${role}` : "Sign in", at, role ? { role } : {}));
  src.list.addAll((sub?.steps ?? []).filter((s) => s.kind === "shot"));
}

/**
 * External subflows: only under flowsDir, read once (a second run reuses the steps read the first time). Their
 * screenshots join the flow's screens; their steps are returned for the caller to place. One elsewhere in the
 * checkout (a shared sign-in next to the flows folder) is not read, but noted: editing it stales the flow's screens.
 */
function followFile(ref: string, w: Walker, file: string | null): SubflowRead | null {
  const { flowsDir, read, within } = w.opts;
  if (!file || !flowsDir || ref.includes("${")) return null;
  const abs = resolve(dirname(file), ref);
  const root = resolve(flowsDir);
  if (abs !== root && !abs.startsWith(root + sep)) {
    if (within?.(abs)) w.outside.add(abs);
    return null;
  }
  const known = w.files.get(abs);
  if (known) return known;
  w.visited.add(abs);
  const entry: SubflowRead = { text: read ? read(abs) : readOrNull(abs), steps: null };
  w.files.set(abs, entry);
  if (entry.text == null) return entry;
  const docs = readMaestroDocs(entry.text);
  for (const e of docs.errors) w.errors.push(`${relative(root, abs)}: ${e}`);
  const rel = w.opts.relPath ? w.opts.relPath(abs) : relative(root, abs).split(sep).join("/");
  const list = new StepList();
  walkCommands(docs.commands, w, { file: abs, rel, lines: docs.lines, list }, docs.commandsNode);
  entry.steps = list.steps;
  return entry;
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ Playwright

const IDENT = String.raw`[A-Za-z_$][\w$.]*`;
const SHOT_RE = new RegExp(String.raw`\bshot\s*\(\s*${IDENT}\s*,\s*(?:${IDENT}\s*,\s*)?${STR}`, "g");
const TEST_RE = new RegExp(String.raw`\btest(?:\.only|\.fixme|\.slow)?\s*\(\s*${STR}`, "g");
const DESCRIBE_RE = new RegExp(String.raw`\btest\.describe(?:\.\w+)?\s*\(\s*${STR}`, "g");
const VIA_RES: RegExp[] = [
  new RegExp(String.raw`\.goto\s*\(\s*${STR}`, "g"),
  new RegExp(String.raw`\.getBy(?:Text|Label|TestId|Placeholder)\s*\(\s*${STR}`, "g"),
  new RegExp(String.raw`\.getByRole\s*\([^)]*?\bname\s*:\s*${STR}`, "g"),
  new RegExp(String.raw`\.(?:click|tap|check|press|fill)\s*\(\s*${STR}`, "g"),
];

const strValue = (m: RegExpMatchArray): string | null => literal(m, 1);

export function scanPlaywrightSpec(text: string, reader: HelperReader | null = null): ParsedFlow {
  const { title, watch } = headerComments(text);
  const vias: { at: number; label: string }[] = [];
  for (const re of VIA_RES) {
    for (const m of text.matchAll(re)) {
      const label = strValue(m);
      if (label) vias.push({ at: m.index ?? 0, label });
    }
  }
  vias.sort((a, b) => a.at - b.at);
  const screens: { name: string; via: string | null }[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(SHOT_RE)) {
    const name = strValue(m);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const at = m.index ?? 0;
    let via: string | null = null;
    for (const v of vias) {
      if (v.at >= at) break;
      via = v.label;
    }
    screens.push({ name, via: via ? cleanLabel(via) : null });
  }
  const first = (re: RegExp): string | null => {
    for (const m of text.matchAll(re)) {
      const v = strValue(m);
      if (v) return v;
    }
    return null;
  };
  return {
    name: first(TEST_RE) ?? first(DESCRIBE_RE),
    titleComment: title,
    watch,
    screens,
    steps: scanPlaywrightSteps(text, reader),
    appId: null,
    errors: [],
    subflows: [],
    outside: [],
  };
}

// ------------------------------------------------------------------ apps

const MAESTRO_INCLUDE = ["**/*.yaml", "**/*.yml"];
const SPEC_INCLUDE = ["**/*.spec.ts", "**/*.spec.tsx", "**/*.spec.js", "**/*.spec.mjs"];
/** Never flows: the launch helper vibeboard writes and Maestro's folder config. */
const ALWAYS_EXCLUDE = ["vibeboard/**", "config.yaml", "config.yml"];

export function isSpecFile(path: string): boolean {
  return /\.(?:ts|tsx|js|mjs|cjs)$/.test(path);
}

/** Playwright's own default also runs *.test.* files: flows only inside a dedicated flows folder, never the repo root. */
const TEST_INCLUDE = ["**/*.test.ts", "**/*.test.tsx", "**/*.test.js", "**/*.test.mjs"];

/**
 * The flow files of an app with no `include`: Playwright specs (and, in a flowsDir of its own such as tests/e2e,
 * Playwright's default *.test.* names too, so a repo's existing e2e tests are flows), or Maestro YAML.
 */
export function defaultInclude(app: AppConfig): string[] {
  if (app.runner === "playwright") return flowsDirOf(app) ? [...SPEC_INCLUDE, ...TEST_INCLUDE] : SPEC_INCLUDE;
  if (app.runner === "maestro") return MAESTRO_INCLUDE;
  return [...MAESTRO_INCLUDE, ...SPEC_INCLUDE];
}

/** An app's flowsDir as a repo-relative posix path ("" for the repo root). */
export function flowsDirOf(app: AppConfig): string {
  const dir = app.flowsDir.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return dir === "." ? "" : dir;
}

/** Repo-relative posix path of a flow file under an app's flowsDir. */
export function flowPath(app: AppConfig, relToFlowsDir: string): string {
  const dir = flowsDirOf(app);
  return dir ? `${dir}/${relToFlowsDir}` : relToFlowsDir;
}

/** Whether a repo-relative path is a flow of this app (under flowsDir, included, not excluded). */
export function isAppFlow(app: AppConfig, repoRelPath: string): boolean {
  const dir = flowsDirOf(app);
  const prefix = dir ? `${dir}/` : "";
  const path = repoRelPath.replace(/\\/g, "/");
  if (prefix && !path.startsWith(prefix)) return false;
  const rel = path.slice(prefix.length);
  const include = app.include?.length ? app.include : defaultInclude(app);
  return matchesAny(rel, include) && !matchesAny(rel, [...ALWAYS_EXCLUDE, ...(app.exclude ?? [])]);
}

/** Parse one flow file (absolute path) into a DiscoveredFlow. */
export function parseFlowFile(input: { root: string; appId: string; app: AppConfig; config: VibeBoardConfig; repoRelPath: string; text: string }): DiscoveredFlow & { errors: string[]; subflows: string[]; steps: FlowStep[]; deps: string[] } {
  const { root, app, config, repoRelPath, text } = input;
  const abs = flowFileAt(root, app, repoRelPath);
  const flowsDir = flowsFolderOf(root, app);
  const idOf = (p: string): string => flowIdOf(root, app, p);
  const spec = isSpecFile(repoRelPath);
  // A flow's helpers and subflows live anywhere in the checkout (or, for a store app, in the store folder).
  const within = (p: string): boolean => isInside(root, p) || (!!app.flowStore && isInside(app.flowStore, p));
  const parsed = spec ? scanPlaywrightSpec(text, { file: abs, within, relPath: idOf }) : parseMaestroFlow(text, { file: abs, flowsDir, relPath: idOf, within });
  const base = repoRelPath.split("/").pop() ?? repoRelPath;
  const stem = base.replace(/\.(spec|test)\.[a-z]+$/i, "").replace(/\.[a-z]+$/i, "");
  const map = config.screens?.map ?? {};
  const subflows = parsed.subflows.map(idOf);
  return {
    path: repoRelPath,
    app: input.appId,
    name: parsed.name ?? parsed.titleComment ?? titleFromId(stem),
    watch: parsed.watch,
    roles: flowRoles(text, parsed.steps),
    variantRoles: headerComments(text).variantRoles,
    screens: parsed.screens.map((s) => ({ name: s.name, screenId: map[s.name] ?? s.name, via: s.via })),
    steps: parsed.steps.map((s) => (s.kind === "shot" && s.screenId ? screenStep(s, map[s.screenId] ?? s.screenId) : s)),
    deps: spec ? importedFiles(abs, text, { within }).map(idOf) : [...subflows, ...parsed.outside.map(idOf)],
    errors: parsed.errors,
    subflows,
  };
}

/**
 * The roles a flow signs in as: the <ROLE>_EMAIL / <ROLE>_PASSWORD it reads, then the roles its sign-in steps name.
 * A flow that signs in through vibeboard's helper (`signIn(page, "member", login)`) never names MEMBER_EMAIL itself:
 * the helper reads it, so its sign-in step is what says the flow is a member's.
 */
function flowRoles(text: string, steps: readonly FlowStep[]): string[] {
  const fromSteps = steps.flatMap((s) => (s.kind === "sign-in" && typeof s.role === "string" && ACCOUNT_ID.test(s.role) ? [s.role] : []));
  return [...new Set([...rolesInFlow(text), ...fromSteps])];
}

/** A shot step named after its screen id (screens.map applied), as the board shows it. */
function screenStep(step: FlowStep, screenId: string): FlowStep {
  return { ...step, screenId, label: makeStep("shot", `Screenshot ${screenId}`).label };
}

const HELPER_FILE = /(?:^|\/)vibeboard(?:\.(?:ts|tsx|js|mjs|cjs))?$/;
const HELPER_IMPORT = /\b(?:from\s*|import\s*\(\s*)["'](?:[^"']*\/)?vibeboard(?:\.(?:ts|tsx|js|mjs|cjs))?["']/;
const SHOT_CALL = /\bshot\s*\(/;

/**
 * Whether a Playwright spec is a vibeboard flow: it calls shot(), imports vibeboard's helper (vibeboard.ts next to
 * the flows), or uses a file that does (deps, repo-relative). A repo's other tests never reach the board or a run.
 */
export function isVibeboardSpec(text: string, deps: readonly string[] = []): boolean {
  return SHOT_CALL.test(text) || HELPER_IMPORT.test(text) || deps.some((d) => HELPER_FILE.test(d.replace(/\\/g, "/")));
}

const toldSkipped = new Set<string>();
/** Each skipped spec is said once per process, not on every refresh. */
function logSkippedOnce(message: string): void {
  if (toldSkipped.has(message)) return;
  toldSkipped.add(message);
  console.warn(message);
}

/**
 * Every flow of every app, read from `root` (the main checkout). Files other flows run as
 * subflows (login, launch…) are building blocks, not lanes; each flow lists them in its deps.
 * A Playwright spec that never uses vibeboard's helper (isVibeboardSpec) is skipped and logged as
 * "not a vibeboard flow".
 */
export async function discoverAll(root: string, config: VibeBoardConfig, opts: { log?: (message: string) => void } = {}): Promise<(DiscoveredFlow & { errors: string[] })[]> {
  const log = opts.log ?? logSkippedOnce;
  const out: (DiscoveredFlow & { errors: string[]; subflows: string[] })[] = [];
  for (const [appId, app] of Object.entries(config.apps ?? {})) {
    const dir = flowsFolderOf(root, app);
    if (!existsSync(dir)) continue;
    for (const rel of await walkFiles(dir)) {
      const repoRelPath = flowPath(app, rel);
      if (!isAppFlow(app, repoRelPath)) continue;
      let text: string;
      try {
        text = await readFile(join(dir, rel), "utf8");
      } catch {
        continue;
      }
      const flow = parseFlowFile({ root, appId, app, config, repoRelPath, text });
      if (isSpecFile(repoRelPath) && !flow.screens.length && !isVibeboardSpec(text, flow.deps)) {
        log(`${repoRelPath}: not a vibeboard flow (no shot() and no import of vibeboard's helper), skipped`);
        continue;
      }
      out.push(flow);
    }
  }
  const used = new Set(out.flatMap((f) => f.subflows));
  return out.filter((f) => !used.has(f.path)).map(({ subflows: _subflows, ...flow }) => flow);
}

/** The app whose flowsDir contains this repo-relative path (first match). */
export function appForPath(config: VibeBoardConfig, repoRelPath: string): string | null {
  for (const [appId, app] of Object.entries(config.apps ?? {})) if (isAppFlow(app, repoRelPath)) return appId;
  return null;
}
