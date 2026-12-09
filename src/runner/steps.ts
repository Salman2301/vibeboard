// Flow steps: what a flow does, in order, as the board shows it (Sign in as admin → Tap "Settings" →
// Screenshot settings). discovery.ts walks Maestro YAML and adds its steps through a StepList; Playwright
// specs are scanned here with regexes and a small tokenizer, like the rest of discovery (a real parse would
// need a TS toolchain). A step never carries what a flow types: an input is "Type into <field>" whatever the
// value, since it may be a password or a token.
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { FlowStep, FlowStepKind } from "../shared/types.ts";

/** A flow lists at most this many steps: a long journey stays readable, a generated loop does not flood the card. */
export const MAX_STEPS = 200;
const MAX_LABEL = 120;
/** A spec's helpers are followed this far (they import each other), so a big helper tree cannot stall discovery. */
const MAX_DEPS = 50;

/** ".*Share.*" -> "Share": regex padding is noise on a label. */
export function cleanLabel(label: string, max = 80): string {
  const trimmed = label.trim().replace(/^\.\*/, "").replace(/\.\*$/, "").trim();
  return (trimmed || label.trim()).slice(0, max);
}

/** `"Settings"`: a target's name cleaned and quoted, for `Tap "Settings"`. */
export const quoted = (name: string): string => `"${cleanLabel(name, MAX_LABEL)}"`;

/** Where a step is written: its 1-based line, and the other file it comes from (a subflow), repo-relative. */
export interface StepAt {
  line?: number;
  file?: string | null;
}

/** A step with only the fields it has, its label on one line and at most MAX_LABEL characters. */
export function makeStep(kind: FlowStepKind, label: string, at: StepAt = {}, extra: Pick<FlowStep, "screenId" | "url" | "role"> = {}): FlowStep {
  const text = label.replace(/\s+/g, " ").trim();
  const step: FlowStep = { kind, label: text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1)}…` : text };
  if (extra.screenId) step.screenId = extra.screenId;
  if (extra.url) step.url = extra.url;
  if (extra.role) step.role = extra.role;
  if (at.line) step.line = at.line;
  if (at.file) step.file = at.file;
  return step;
}

// ------------------------------------------------------------------ sign-in

/** git's own identity variables (GIT_AUTHOR_EMAIL, GIT_COMMITTER_EMAIL): never a sign-in role. */
const NOT_A_ROLE = String.raw`(?!GIT_(?:AUTHOR|COMMITTER)_(?:EMAIL|PASSWORD)\b)`;
const ROLE_VAR = new RegExp(String.raw`\b${NOT_A_ROLE}([A-Z][A-Z0-9_]*)_(?:EMAIL|PASSWORD)\b`, "g");
const EMAIL_VAR = new RegExp(String.raw`\b${NOT_A_ROLE}([A-Z][A-Z0-9_]*)_EMAIL\b`);
const PASSWORD_VAR = /\b[A-Z][A-Z0-9_]*_PASSWORD\b/;
/** Taps that send a sign-in form: they belong to the sign-in step. */
const SUBMIT = /sign[- ]?in|log[- ]?in|continue|submit|next/i;
/** Sign-in subflows by file name: signin.yaml, log-in-member.yaml, auth.yaml (not author.yaml). */
const SIGN_IN_FILE = /sign[-_]?in|log[-_]?in|(?:^|[^a-z])auth(?!or)/i;

/** ADMIN_ACME → "admin-acme", the role id flows and accounts use (see accountEnvNames). */
const roleId = (name: string): string => name.toLowerCase().replace(/_/g, "-");

/**
 * The sign-in roles a flow's text reads (<ROLE>_EMAIL / <ROLE>_PASSWORD), in order of first use, as
 * role ids: lower-case with "_" as "-" (ADMIN_ACME_EMAIL → "admin-acme", see accountEnvNames). Read
 * from the text alone, so lanes whose roles have no account saved yet (an explore task's) get them too.
 */
export function rolesInFlow(text: string): string[] {
  const roles: string[] = [];
  for (const m of text.matchAll(ROLE_VAR)) {
    const role = roleId(m[1]);
    if (!roles.includes(role)) roles.push(role);
  }
  return roles;
}

/**
 * Whether a Maestro runFlow subflow signs in, and as whom: it reads <ROLE>_EMAIL / <ROLE>_PASSWORD (in the env
 * the caller passes it, or in its own text), or its file name says so. The role id ("" when the role is not
 * known), or null when it does not sign in.
 */
export function subflowSignIn(stem: string, env: unknown, text: string | null): string | null {
  const passed = env && typeof env === "object" ? Object.values(env).filter((v) => typeof v === "string") : [];
  const role = rolesInFlow(passed.join(" "))[0] ?? (text ? rolesInFlow(text)[0] : undefined);
  if (role) return role;
  return SIGN_IN_FILE.test(stem) ? "" : null;
}

export interface AddOptions {
  /** What an input types, raw: read for <ROLE>_EMAIL / <ROLE>_PASSWORD only, never kept. */
  typed?: string | null;
  /** The field a tap or an input targets (to drop the tap that focused the email field of a sign-in). */
  field?: string | null;
  /** A step that does not end a sign-in under way (hide the keyboard, wait for animations): dropped inside one. */
  filler?: boolean;
}

/**
 * A flow's steps as they are read, at most MAX_STEPS. A sign-in typed inline (an input that reads <ROLE>_EMAIL)
 * becomes one "Sign in as <role>" step that takes in the rest of the form: the tap that focused the email field,
 * the taps before the password (its field, a "Next" of a two-step form), the password and the submit tap.
 */
export class StepList {
  readonly steps: FlowStep[] = [];
  private signingIn: { password: boolean } | null = null;
  /** The field of the last step when it is a tap, else null. */
  private tapped: string | null = null;

  add(step: FlowStep, opts: AddOptions = {}): void {
    if (this.absorbs(step, opts)) return;
    const role = step.kind === "input" && opts.typed ? EMAIL_VAR.exec(opts.typed)?.[1] : undefined;
    if (role) {
      if (this.tapped !== null && this.tapped === opts.field) this.steps.pop();
      const id = roleId(role);
      step = makeStep("sign-in", `Sign in as ${id}`, step, { role: id });
      this.signingIn = { password: false };
    }
    this.push(step, step.kind === "tap" ? (opts.field ?? null) : null);
  }

  /** Steps read elsewhere (a subflow's), as they are. */
  addAll(steps: FlowStep[]): void {
    this.signingIn = null;
    for (const step of steps) this.push({ ...step }, null);
  }

  private push(step: FlowStep, tapped: string | null): void {
    if (this.steps.length >= MAX_STEPS) {
      this.tapped = null;
      return;
    }
    this.steps.push(step);
    this.tapped = tapped;
  }

  private absorbs(step: FlowStep, opts: AddOptions): boolean {
    const form = this.signingIn;
    if (!form) return false;
    if (opts.filler) return true;
    if (step.kind === "input" && opts.typed && PASSWORD_VAR.test(opts.typed)) {
      form.password = true;
      return true;
    }
    if (step.kind === "tap" && !form.password) return true;
    this.signingIn = null;
    return step.kind === "tap" && SUBMIT.test(step.label);
  }
}

// ------------------------------------------------------------------ Playwright: tokens

/** A string literal; its text is in group 1, 2 or 3 (double, single, backtick). */
export const STR = String.raw`(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|` + "`((?:[^`\\\\]|\\\\.)*)`)";
/** A string or a regex literal (`name: /save/i`); the regex source is the 4th group. */
const NAME = String.raw`(?:${STR}|\/((?:[^/\\\n]|\\.)+)\/[a-z]*)`;

/** The text of a STR match starting at group `k`; null for a template with ${…} (its value is not known). */
export function literal(m: RegExpMatchArray, k = 1): string | null {
  const v = m[k] ?? m[k + 1] ?? m[k + 2];
  if (v == null || v.includes("${")) return null;
  return v.replace(/\\(.)/g, "$1");
}

/** The text of a NAME match starting at group `k`: the string, or the regex source without anchors and escapes. */
function nameAt(m: RegExpMatchArray, k: number): string | null {
  const source = m[k + 3];
  return literal(m, k) ?? (source ? source.replace(/^\^/, "").replace(/\$$/, "").replace(/\\(.)/g, "$1") : null);
}

const LITERAL = new RegExp(`^${STR}$`);
const REGEX_LITERAL = /^\/((?:[^/\\\n]|\\.)+)\/[a-z]*$/;
const literalOf = (arg: string | undefined): string | null => {
  const m = arg ? LITERAL.exec(arg) : null;
  return m ? literal(m) : null;
};
/** A string or regex argument as text (`/\/settings$/` → "/settings"). */
const textOf = (arg: string | undefined): string | null => {
  const m = arg ? REGEX_LITERAL.exec(arg) : null;
  return literalOf(arg) ?? (m ? m[1].replace(/^\^/, "").replace(/\$$/, "").replace(/\\(.)/g, "$1") : null);
};

/** After these a "/" starts a regex literal, not a division. */
const REGEX_AFTER = /[(,=:[!&|?{};+\-*%<>~^]/;

function skipString(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") j += 2;
    else if (c === quote) return j + 1;
    else if (c === "\n" && quote !== "`") return j;
    else j++;
  }
  return j;
}

/** The end of the regex literal at `i`; i + 1 when it turns out not to be one (a line break before its end). */
function skipRegex(src: string, i: number): number {
  let inClass = false;
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") j += 2;
    else if (c === "\n") return i + 1;
    else if (c === "[" || c === "]") {
      inClass = c === "[";
      j++;
    } else if (c === "/" && !inClass) {
      j++;
      while (/[a-z]/i.test(src[j] ?? "")) j++;
      return j;
    } else j++;
  }
  return i + 1;
}

/** The text with comments blanked out (offsets and line breaks kept): a commented-out call is not a step. */
export function maskComments(src: string): string {
  let out = "";
  let last = 0;
  let prev = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && (next === "/" || next === "*")) {
      const close = next === "/" ? src.indexOf("\n", i) : src.indexOf("*/", i + 2);
      const end = close < 0 ? src.length : next === "/" ? close : close + 2;
      out += src.slice(last, i) + src.slice(i, end).replace(/[^\n]/g, " ");
      last = i = end;
    } else if (c === '"' || c === "'" || c === "`") {
      i = skipString(src, i);
      prev = c;
    } else if (c === "/" && (prev === "" || REGEX_AFTER.test(prev))) {
      i = skipRegex(src, i);
      prev = "/";
    } else {
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  }
  return out + src.slice(last);
}

/** Calls `visit` with each code character's index from `from` to `to`, stepping over strings and regex literals; true stops. */
function eachCode(src: string, from: number, to: number, visit: (i: number) => boolean | void): void {
  let prev = "";
  let i = from;
  while (i < to) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(src, i);
      prev = c;
      continue;
    }
    if (c === "/" && (prev === "" || REGEX_AFTER.test(prev))) {
      const end = skipRegex(src, i);
      if (end > i + 1) {
        i = end;
        prev = "/";
        continue;
      }
    }
    if (visit(i)) return;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
}

/** The index of the bracket that closes the one at `open`, or -1. */
function closeOf(src: string, open: number): number {
  let depth = 0;
  let at = -1;
  eachCode(src, open, src.length, (i) => {
    const c = src[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) {
        at = i;
        return true;
      }
    }
    return false;
  });
  return at;
}

/** The top-level arguments of the call whose "(" is at `open`, trimmed, and the index of its ")". */
function argsOf(src: string, open: number): { list: string[]; end: number } {
  const close = closeOf(src, open);
  const end = close < 0 ? src.length : close;
  const list: string[] = [];
  let depth = 0;
  let start = open + 1;
  eachCode(src, open + 1, end, (i) => {
    const c = src[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      list.push(src.slice(start, i).trim());
      start = i + 1;
    }
  });
  const last = src.slice(start, end).trim();
  if (last) list.push(last);
  return { list, end };
}

/** The last character before `i` that is not a space ("" at the start). */
function before(src: string, i: number): string {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j])) j--;
  return j >= 0 ? src[j] : "";
}

/** A line break inside a statement: the line ends on an operator, or the next one goes on with ".x" / "?.x". */
function continues(src: string, i: number): boolean {
  const prev = before(src, i);
  if (prev && ".,([=+-*/%&|?:!<>".includes(prev)) return true;
  let j = i + 1;
  while (j < src.length && /\s/.test(src[j])) j++;
  return src[j] === "." || src[j] === "?";
}

/** A "{" that opens a block (a function body, if/for/else) rather than an object literal or a destructuring. */
function opensBlock(src: string, i: number, start: number): boolean {
  const prev = before(src, i);
  if (prev === "" || prev === ">" || prev === ")" || prev === ";" || prev === "{" || prev === "}") return true;
  // `else {`, `catch {`, and a function's return type: `function open(page: Page): void {`.
  return /\b(?:else|try|catch|finally|do)\s*$|\)\s*:\s*[^{}()=;\s][^{}()=;]*$/.test(src.slice(start, i));
}

interface Statement {
  start: number;
  text: string;
}

/**
 * The statements from `from` to `to`, split at ";", at line breaks that do not continue the statement, and
 * around blocks (test.step bodies, if blocks); object literals stay inside their statement.
 */
function statementsIn(src: string, from: number, to: number): Statement[] {
  const out: Statement[] = [];
  const braces: { block: boolean; depth: number }[] = [];
  let depth = 0;
  let start = from;
  const cut = (i: number): void => {
    const text = src.slice(start, i);
    if (text.trim()) out.push({ start: start + (text.length - text.trimStart().length), text: text.trim() });
    start = i + 1;
  };
  eachCode(src, from, to, (i) => {
    const c = src[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "{") {
      const block = opensBlock(src, i, start);
      braces.push({ block, depth });
      if (block) {
        cut(i);
        depth = 0;
      } else depth++;
    } else if (c === "}") {
      const top = braces.pop();
      if (top?.block) {
        cut(i);
        depth = top.depth;
      } else depth = Math.max(0, depth - 1);
    } else if ((c === ";" && depth === 0) || (c === "\n" && depth === 0 && !continues(src, i))) cut(i);
  });
  cut(to);
  return out;
}

/** Line starts, for 1-based line numbers of offsets. */
function lineIndex(src: string): number[] {
  const starts = [0];
  for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

// ------------------------------------------------------------------ Playwright: steps

/** What a locator points at: its accessible name or text when the file says it, else its role. */
interface Target {
  name: string | null;
  role: string | null;
}

/** "text=Sign in" → "Sign in"; CSS selectors stay as they are (still the best name the file gives). */
const selectorName = (selector: string | null): string | null => (selector ? selector.replace(/^(?:internal:)?text=/, "").replace(/^"(.*)"$/, "$1") : null);

const LOCATORS: { re: RegExp; read: (m: RegExpMatchArray) => Target }[] = [
  { re: new RegExp(String.raw`\bgetByRole\s*\(\s*${STR}(?:\s*,\s*\{[^{}]*?\bname\s*:\s*${NAME})?`, "g"), read: (m) => ({ name: nameAt(m, 4), role: literal(m, 1) }) },
  { re: new RegExp(String.raw`\bgetBy(?:Text|Label|TestId|Placeholder|AltText|Title)\s*\(\s*${NAME}`, "g"), read: (m) => ({ name: nameAt(m, 1), role: null }) },
  { re: new RegExp(String.raw`\blocator\s*\(\s*${STR}(?:\s*,\s*\{[^{}]*?\bhasText\s*:\s*${NAME})?`, "g"), read: (m) => ({ name: nameAt(m, 4) ?? selectorName(literal(m, 1)), role: null }) },
  { re: new RegExp(String.raw`\bfilter\s*\(\s*\{[^{}]*?\bhasText\s*:\s*${NAME}`, "g"), read: (m) => ({ name: nameAt(m, 1), role: null }) },
];

/** The target of a call chain: its last locator, or the locator a variable it starts from was set to. */
function targetOf(chain: string, vars: Map<string, Target>): Target | null {
  let best: { at: number; target: Target } | null = null;
  for (const { re, read } of LOCATORS) {
    for (const m of chain.matchAll(re)) if (!best || (m.index ?? 0) > best.at) best = { at: m.index ?? 0, target: read(m) };
  }
  if (best) return best.target;
  const receiver = /([A-Za-z_$][\w$]*)\s*$/.exec(chain)?.[1];
  return receiver ? (vars.get(receiver) ?? null) : null;
}

const targetLabel = (t: Target | null, named: (n: string) => string, roled: (r: string) => string, none: string): string =>
  t?.name ? named(quoted(t.name)) : t?.role ? roled(t.role) : none;

/** Calls the board does not show as a "Run <fn>" step: the test API and the helpers read as their own steps. */
const NOT_SUBFLOWS = new Set(["expect", "test", "shot", "require"]);
/** Helpers that sign in: signIn(page, "admin"), login(page), logInAs(page, "member"), authenticate(page). */
const SIGN_IN_FN = /^(?:sign_?in|log_?in|authenticate)(?:As\w*)?$/i;

const METHOD =
  /\.\s*(goto|click|dblclick|tap|check|fill|type|pressSequentially|press|waitForURL|waitForLoadState|waitForTimeout|waitForSelector|toBeVisible|toHaveText|toContainText|toHaveURL|snap[A-Za-z]*)\s*\(/g;
/**
 * Screenshot helpers: vibeboard's shot(), and the wrappers specs build around it (`b.snap("list")`,
 * `snapList("list")`); the first string argument names the screen (a prefix added at run time is matched later,
 * against the screens the flow's runs took).
 */
const SHOT_FN = /^(?:shot|snap[A-Za-z]*)$/;
const CALL = /(?<![\w$.])(?<!\b(?:function|new)\s*)([A-Za-z_$][\w$]*)\s*\(/g;
const EXPECT = /(?<![\w$.])expect(?:\.soft)?\s*\(/g;
const ASSIGN = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*/;

interface Action {
  name: string;
  /** Where the call starts in the statement (its "." for a method), its "(" and its ")". */
  at: number;
  open: number;
  end: number;
  method: boolean;
}

/** The calls of a statement that make steps, in order; a call inside another's arguments is left to that one. */
function actionsIn(text: string, fns: Set<string>): Action[] {
  const found: Action[] = [];
  for (const m of text.matchAll(METHOD)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    found.push({ name: m[1], at: m.index ?? 0, open, end: argsOf(text, open).end, method: true });
  }
  for (const m of text.matchAll(CALL)) {
    const name = m[1];
    if (!SHOT_FN.test(name) && !SIGN_IN_FN.test(name) && (!fns.has(name) || NOT_SUBFLOWS.has(name))) continue;
    const open = (m.index ?? 0) + m[0].length - 1;
    found.push({ name, at: m.index ?? 0, open, end: argsOf(text, open).end, method: false });
  }
  found.sort((a, b) => a.at - b.at);
  const out: Action[] = [];
  for (const a of found) if (!out.some((o) => a.at > o.open && a.at < o.end)) out.push(a);
  return out;
}

interface SpecScan {
  list: StepList;
  /** Variables set to a locator: `const email = page.getByLabel("Email")`. */
  vars: Map<string, Target>;
  /** Variables set from a sign-in variable, to their code: `const email = process.env.ADMIN_EMAIL!` (a fill of `email` signs in). */
  envReads: Map<string, string>;
  fns: Set<string>;
  /** The source being read (comments masked): the spec, or a helper file a call was followed into. */
  src: string;
  lines: number[];
  /** Its absolute path when known, and its repo-relative path when it is a helper file (steps from it carry it). */
  file: string | null;
  fileRel: string | null;
  /** Sign-in helper calls of `src` whose own steps are not listed (they are one "Sign in" step). */
  signIns: Range[];
  /** How deep in helper calls, the helpers being read (no recursion), and the literal arguments bound to their parameters. */
  depth: number;
  stack: Set<string>;
  bindings: Map<string, string>;
  reader: HelperReader | null;
}

/**
 * How a spec's helpers are read: a call to a function the spec defines or imports from a local file
 * (`requirementPosition(board(page, testInfo, ""))` from "./flows") lists that function's steps, so a spec that
 * hands its journey to a helper still shows its way in.
 */
export interface HelperReader {
  /** The spec's absolute path. */
  file: string;
  /** Files that may be read (the checkout); never node_modules. */
  within: (abs: string) => boolean;
  /** The repo-relative path of a file, for the steps read from it. */
  relPath: (abs: string) => string;
  read?: (abs: string) => string | null;
  exists?: (abs: string) => boolean;
}

/** Helper calls are followed this deep (a journey helper calling openList calling visit). */
const MAX_HELPER_DEPTH = 4;

/** One action as a step; `chain` is the statement text from the previous action up to this one. */
function readAction(a: Action, text: string, chain: string, at: StepAt, scan: SpecScan): void {
  const args = argsOf(text, a.open).list;
  const add = (kind: FlowStepKind, label: string, extra: Pick<FlowStep, "screenId" | "url" | "role"> = {}, opts: AddOptions = {}): void =>
    scan.list.add(makeStep(kind, label, at, extra), opts);
  if (!a.method) {
    if (SHOT_FN.test(a.name)) {
      const name = args.slice(0, 3).map(literalOf).find((v) => v);
      if (name) add("shot", `Screenshot ${name}`, { screenId: name });
    } else if (SIGN_IN_FN.test(a.name)) {
      const role = args.map(literalOf).find((v) => v) ?? helperRole(a.name, scan);
      add("sign-in", role ? `Sign in as ${roleId(role)}` : "Sign in", role ? { role: roleId(role) } : {});
    } else if (a.name === "expectAccess") {
      // vibeboard's helper: where a role that cannot reach the screen stops ("no access"), not a subflow.
      add("assert", "Check access");
    } else if (!inlineCall(a.name, args, scan) && args.some((arg) => /\bpage\b/.test(arg))) add("subflow", `Run ${a.name}`);
    return;
  }
  if (a.name.startsWith("snap")) {
    const name = literalOf(args[0]);
    if (name) add("shot", `Screenshot ${name}`, { screenId: name });
    return;
  }
  // page.click("#save") / page.fill("#email", value): a selector first; a locator's own calls never take one
  // (locator.fill(value, { force }) has an options object second).
  const receiverIsCall = /[)\]]\s*$/.test(chain);
  const selector = !receiverIsCall ? literalOf(args[0]) : null;
  switch (a.name) {
    case "goto": {
      const url = literalOf(args[0]);
      const shown = url ?? (args[0] ?? "").replace(/^`(.*)`$/s, "$1");
      add("goto", shown ? `Go to ${shown}` : "Go to a page", url ? { url } : {});
      return;
    }
    case "click":
    case "dblclick":
    case "tap":
    case "check": {
      const target = selector ? { name: selectorName(selector), role: null } : targetOf(chain, scan.vars);
      add("tap", targetLabel(target, (n) => `Click ${n}`, (r) => `Click the ${r}`, "Click"), {}, { field: target?.name ?? null });
      return;
    }
    case "fill":
    case "type":
    case "pressSequentially": {
      const bySelector = selector !== null && args.length >= 2 && !args[1].startsWith("{") && !scan.vars.has(/([A-Za-z_$][\w$]*)\s*$/.exec(chain)?.[1] ?? "");
      const field = bySelector ? selectorName(selector) : (targetOf(chain, scan.vars)?.name ?? null);
      const typed = (bySelector ? args[1] : args[0]) ?? "";
      add("input", field ? `Type into ${quoted(field)}` : "Type text", {}, { typed: scan.envReads.get(typed) ?? typed, field });
      return;
    }
    case "press": {
      const key = literalOf(args[args.length - 1]);
      add("other", key ? `Press ${key}` : "Press a key");
      return;
    }
    case "waitForURL": {
      const url = textOf(args[0]);
      add("wait", url ? `Wait for ${url}` : "Wait for the page");
      return;
    }
    case "waitForLoadState":
      add("wait", "Wait for the page to load", {}, { filler: true });
      return;
    case "waitForTimeout":
      add("wait", /^\d+$/.test(args[0] ?? "") ? `Wait ${args[0]} ms` : "Wait", {}, { filler: true });
      return;
    case "waitForSelector": {
      const sel = selectorName(literalOf(args[0]));
      add("wait", sel ? `Wait for ${quoted(sel)}` : "Wait");
      return;
    }
    default:
      readExpect(a.name, args, chain, add, scan);
  }
}

/** expect(x).toBeVisible() / toHaveText("…") / toContainText("…") / toHaveURL("…") as `See "…"`. */
function readExpect(matcher: string, args: string[], chain: string, add: (kind: FlowStepKind, label: string) => void, scan: SpecScan): void {
  const not = /\.\s*not\s*$/.test(chain);
  const see = (what: string): string => (not ? `See no ${what}` : `See ${what}`);
  const expects = [...chain.matchAll(EXPECT)];
  const last = expects[expects.length - 1];
  const subject = last ? argsOf(chain, (last.index ?? 0) + last[0].length - 1).list[0] : undefined;
  if (matcher === "toHaveURL") {
    const url = textOf(args[0]);
    add("assert", url ? see(quoted(url)) : "Check the URL");
    return;
  }
  const text = matcher === "toBeVisible" ? null : textOf(args[0]);
  if (text) return add("assert", see(quoted(text)));
  const target = subject ? targetOf(subject, scan.vars) : null;
  add("assert", targetLabel(target, see, (r) => see(`the ${r}`), "Check the page"));
}

function readStatement(st: Statement, scan: SpecScan, line: number): void {
  const text = scan.bindings.size ? bind(st.text, scan.bindings) : st.text;
  const actions = actionsIn(text, scan.fns);
  const assign = ASSIGN.exec(text);
  if (assign && actions.length === 0) {
    const value = text.slice(assign[0].length);
    const target = targetOf(value, scan.vars);
    if (target) scan.vars.set(assign[1], target);
    if (/_(?:EMAIL|PASSWORD)\b/.test(value)) scan.envReads.set(assign[1], value);
    return;
  }
  let from = 0;
  for (const a of actions) {
    readAction(a, text, text.slice(from, a.at), { line, file: scan.fileRel }, scan);
    from = a.end + 1;
  }
}

/** Reads the statements of `range` in the scan's source, leaving out sign-in helpers' own steps (and, at the top of a file, imports). */
function readRange(scan: SpecScan, [from, to]: Range, whole = false): void {
  for (const st of statementsIn(scan.src, from, to)) {
    if (whole && /^(?:import|export)\b/.test(st.text)) continue;
    if (scan.signIns.some((r) => inside(r, st.start))) continue;
    readStatement(st, scan, lineAt(scan.lines, st.start));
  }
}

/** A parameter's name bound to a literal argument, replaced in code only (not inside strings, not `x.name` or `{ name: }`). */
function bind(text: string, bindings: Map<string, string>): string {
  const code = new Set<number>();
  eachCode(text, 0, text.length, (i) => void code.add(i));
  let out = text;
  for (const [name, value] of bindings) {
    const re = new RegExp(String.raw`(?<![\w$.])${name.replace(/\$/g, "\\$")}(?![\w$])(?!\s*:(?!:))`, "g");
    const hits = [...out.matchAll(re)].filter((m) => code.has(m.index ?? -1)).reverse();
    for (const m of hits) out = out.slice(0, m.index) + value + out.slice((m.index ?? 0) + name.length);
    if (hits.length) {
      code.clear();
      eachCode(out, 0, out.length, (i) => void code.add(i));
    }
  }
  return out;
}

/**
 * A call of a function the source defines or imports from a local file, read as that function's steps (its literal
 * arguments bound to its parameters). False when it cannot be followed (unknown, too deep, recursive, a package
 * function), so the caller shows it as "Run <fn>" when it drives the page; a helper that was read but does nothing
 * the board shows (a wait for the network to settle) adds no step.
 */
function inlineCall(name: string, args: string[], scan: SpecScan): boolean {
  if (!scan.reader || scan.depth >= MAX_HELPER_DEPTH || !scan.fns.has(name)) return false;
  const fn = findFunction(name, scan);
  if (!fn) return false;
  const key = `${fn.file ?? ""}#${fn.at}`;
  if (scan.stack.has(key)) return false;
  const bindings = new Map<string, string>();
  fn.params.forEach((param, i) => {
    if (param && args[i] !== undefined && literalOf(args[i]) !== null) bindings.set(param, args[i]);
  });
  const inner: SpecScan = {
    list: scan.list,
    vars: new Map(),
    envReads: new Map(),
    fns: fn.source.fns,
    src: fn.source.src,
    lines: fn.source.lines,
    file: fn.file,
    fileRel: fn.file && scan.reader && fn.file !== scan.reader.file ? scan.reader.relPath(fn.file) : scan.fileRel,
    signIns: fn.source.signIns,
    depth: scan.depth + 1,
    stack: new Set([...scan.stack, key]),
    bindings,
    reader: scan.reader,
  };
  readRange(inner, fn.body);
  return true;
}

/**
 * The role a sign-in helper called with no role signs in as: the one <ROLE>_EMAIL / <ROLE>_PASSWORD its own body reads
 * (`signIn(page)` from "./helpers", reading ADMIN_EMAIL); null when it cannot be read or reads none or several.
 */
function helperRole(name: string, scan: SpecScan): string | null {
  const fn = findFunction(name, scan);
  if (!fn) return null;
  const roles = rolesInFlow(fn.source.src.slice(fn.body[0], fn.body[1]));
  return roles.length === 1 ? roles[0] : null;
}

interface Source {
  src: string;
  lines: number[];
  fns: Set<string>;
  signIns: Range[];
}

const sources = new Map<string, { mtime: number; source: Source }>();

function sourceOf(text: string): Source {
  const src = maskComments(text);
  return { src, lines: lineIndex(src), fns: localFunctions(src), signIns: callRanges(src, SIGN_IN_CALL) };
}

/** A helper file's source, read once per version of it (discovery reads the same helpers for every spec). */
function helperSource(abs: string, reader: HelperReader): Source | null {
  if (reader.read) {
    const text = reader.read(abs);
    return text === null ? null : sourceOf(text);
  }
  let mtime: number;
  try {
    mtime = statSync(abs).mtimeMs;
  } catch {
    return null;
  }
  const hit = sources.get(abs);
  if (hit && hit.mtime === mtime) return hit.source;
  const text = readOrNull(abs);
  if (text === null) return null;
  const source = sourceOf(text);
  sources.set(abs, { mtime, source });
  return source;
}

/** Where a function the scan's source can call is defined: in the source itself, or exported by a file it imports. */
function findFunction(name: string, scan: SpecScan): { file: string | null; at: number; source: Source; params: string[]; body: Range } | null {
  const here: Source = { src: scan.src, lines: scan.lines, fns: scan.fns, signIns: scan.signIns };
  const local = definitionIn(here.src, name);
  if (local) return { file: scan.file, source: here, ...local };
  const reader = scan.reader;
  if (!reader || !scan.file) return null;
  for (const m of scan.src.matchAll(IMPORT_NAMED)) {
    const spec = m[2];
    if (!/^\.\.?(?:\/|$)/.test(spec)) continue;
    const exported = m[1]
      .split(",")
      .map((part) => /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part))
      .find((p) => p && (p[2] ?? p[1]) === name)?.[1];
    if (!exported) continue;
    const abs = resolveImport(scan.file, spec, reader.exists);
    if (!abs || !reader.within(abs) || abs.includes(`${sep}node_modules${sep}`) || !SCRIPT.test(abs)) return null;
    const source = helperSource(abs, reader);
    const def = source ? definitionIn(source.src, exported) : null;
    return source && def ? { file: abs, source, ...def } : null;
  }
  return null;
}

/** `import { a, b as c } from "./x"`: the braces and the module. */
const IMPORT_NAMED = /\bimport\s+(?!type\s)(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"'\n]+)["']/g;

/**
 * A function's definition in a source: `function name(…) {…}` or `const name = (…) => {…}` / `=> expression`
 * (async and exported or not). Its body's range and its simple parameter names ("" for a destructured one).
 */
function definitionIn(src: string, name: string): { at: number; params: string[]; body: Range } | null {
  const id = name.replace(/\$/g, "\\$");
  const decl = new RegExp(String.raw`\bfunction\s*\*?\s*${id}\s*(?:<[^>()]*>\s*)?\(`, "g");
  const arrow = new RegExp(String.raw`\b(?:const|let|var)\s+${id}\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b[^(]*)?\(`, "g");
  for (const re of [decl, arrow]) {
    for (const m of src.matchAll(re)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const close = closeOf(src, open);
      if (close < 0) continue;
      const params = argsOf(src, open).list.map(paramName);
      const body = bodyAfter(src, close + 1);
      if (body) return { at: m.index ?? 0, params, body };
    }
  }
  return null;
}

/** "path: string = '/'" → "path"; destructured parameters ("{ page }") have no simple name. */
function paramName(param: string): string {
  return /^(?:\.\.\.)?([A-Za-z_$][\w$]*)\s*\??\s*(?::|=|$)/.exec(param.trim())?.[1] ?? "";
}

/** The body after a parameter list: a "{…}" block (past a return type and "=>"), or an arrow's expression. */
function bodyAfter(src: string, from: number): Range | null {
  let i = from;
  let arrowed = false;
  // Skip a return type annotation and the arrow: up to the body's "{" or the expression after "=>".
  while (i < src.length) {
    const c = src[i];
    if (c === "{") {
      const close = closeOf(src, i);
      return close < 0 ? null : [i + 1, close];
    }
    if (c === "=" && src[i + 1] === ">") {
      arrowed = true;
      i += 2;
      while (i < src.length && /\s/.test(src[i])) i++;
      if (src[i] === "{") continue;
      // An expression body: to the end of its statement.
      let depth = 0;
      let end = src.length;
      eachCode(src, i, src.length, (j) => {
        const d = src[j];
        if (d === "(" || d === "[" || d === "{") depth++;
        else if (d === ")" || d === "]" || d === "}") {
          if (depth === 0) {
            end = j;
            return true;
          }
          depth--;
        } else if ((d === ";" || d === "\n") && depth === 0) {
          end = j;
          return true;
        }
        return false;
      });
      return [i, end];
    }
    if (c === ";" || (!arrowed && c === "\n" && /^\s*(?:export|function|const|let|var)\b/.test(src.slice(i + 1, i + 40)))) return null;
    i++;
  }
  return null;
}

/** A call of a sign-in helper (SIGN_IN_FN). */
const SIGN_IN_CALL = /(?<![\w$.])(?:sign_?in|log_?in|authenticate)(?:As\w*)?\s*\(/gi;

/** A test(...) call (skip and fixme tests do not run), a beforeEach hook, a describe block. */
const TEST_CALL = /(?<![\w$.])test(?:\.(?:only|fail))?\s*\(/g;
const HOOK_CALL = /(?<![\w$.])test\.beforeEach\s*\(/g;
const DESCRIBE_CALL = /(?<![\w$.])test\.describe(?:\.[A-Za-z]+)*\s*\(/g;

type Range = [number, number];

/** The argument ranges of the calls `re` finds, in order; `nested` keeps the ones inside an earlier one. */
function callRanges(src: string, re: RegExp, nested = false): Range[] {
  const out: Range[] = [];
  let after = -1;
  for (const m of src.matchAll(re)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    if (open < after) continue;
    const close = closeOf(src, open);
    if (close < 0) continue;
    out.push([open + 1, close]);
    if (!nested) after = close;
  }
  return out;
}

const inside = (outer: Range, at: number): boolean => at >= outer[0] && at < outer[1];

/**
 * A spec's tests, each with the beforeEach hooks that run before it, outer ones first: a hook runs before every test
 * of the describe block it is in (the whole file at the top level).
 */
function specTests(src: string): { body: Range | null; hooks: Range[] }[] {
  const describes = callRanges(src, DESCRIBE_CALL, true);
  const whole: Range = [0, src.length];
  const scopeOf = (hook: Range): Range =>
    describes.filter((d) => inside(d, hook[0])).reduce((inner, d) => (d[1] - d[0] < inner[1] - inner[0] ? d : inner), whole);
  const hooks = callRanges(src, HOOK_CALL).map((range) => ({ range, scope: scopeOf(range) }));
  // Outer hooks run first: a wider scope before a narrower one, then source order.
  hooks.sort((a, b) => b.scope[1] - b.scope[0] - (a.scope[1] - a.scope[0]) || a.range[0] - b.range[0]);
  const tests = callRanges(src, TEST_CALL);
  const hooksOf = (at: number | null): Range[] => hooks.filter((h) => at === null || inside(h.scope, at)).map((h) => h.range);
  if (!tests.length) return hooks.length ? [{ body: null, hooks: hooksOf(null) }] : [];
  return tests.map((body) => ({ body, hooks: hooksOf(body[0]) }));
}

const FN_DECL = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
const FN_CONST = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/g;
const IMPORT_CLAUSE = /\bimport\s+(?!type\s)([^'"`;]+?)\s+from\s+["']/g;

/** The functions a spec defines or imports: a call to one with `page` is a step ("Run openMenu"). */
function localFunctions(src: string): Set<string> {
  const names = new Set<string>();
  for (const m of src.matchAll(FN_DECL)) names.add(m[1]);
  for (const m of src.matchAll(FN_CONST)) names.add(m[1]);
  for (const m of src.matchAll(IMPORT_CLAUSE)) {
    const clause = m[1];
    const braces = /\{([^}]*)\}/.exec(clause);
    for (const part of braces ? braces[1].split(",") : []) {
      const name = /([A-Za-z_$][\w$]*)\s*$/.exec(part.trim().replace(/^type\s+/, ""))?.[1];
      if (name) names.add(name);
    }
    for (const part of clause.replace(/\{[^}]*\}/, "").split(",")) {
      const name = /^(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)$/.exec(part.trim())?.[1];
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * A Playwright spec's steps with their lines: only the statements inside its test(...) calls and beforeEach hooks
 * (the whole file, imports aside, when it has none), comments left out. Each test starts on a fresh page, so each
 * reads as its own run: its hooks' steps, then its own. In a spec of several tests every step carries the number of
 * its test, so a screen's way in can keep to the test that takes it.
 */
export function scanPlaywrightSteps(text: string, reader: HelperReader | null = null): FlowStep[] {
  const source = sourceOf(text);
  const src = source.src;
  // A sign-in helper given its login steps inline (`signIn(page, "admin", async (page, creds) => { ... })`) is one
  // step, "Sign in as admin": the steps of the login it is handed are its own.
  const shared = {
    vars: new Map<string, Target>(),
    envReads: new Map<string, string>(),
    fns: source.fns,
    src,
    lines: source.lines,
    file: reader?.file ?? null,
    fileRel: null,
    signIns: source.signIns,
    depth: 0,
    stack: new Set<string>(),
    bindings: new Map<string, string>(),
    reader,
  };
  const read = (scan: SpecScan, range: Range, whole = false): void => readRange(scan, range, whole);
  const tests = specTests(src);
  if (!tests.length) {
    const scan: SpecScan = { ...shared, list: new StepList() };
    read(scan, [0, src.length], true);
    return scan.list.steps;
  }
  const steps: FlowStep[] = [];
  tests.forEach(({ body, hooks }, i) => {
    const scan: SpecScan = { ...shared, list: new StepList() };
    for (const hook of hooks) read(scan, hook);
    if (body) read(scan, body);
    for (const step of scan.list.steps) steps.push(tests.length > 1 ? { ...step, test: i + 1 } : step);
  });
  return steps.slice(0, MAX_STEPS);
}

// ------------------------------------------------------------------ Playwright: imported files

const IMPORT_FROM = /(?:\b(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?|\bimport\s*\(\s*|\brequire\s*\(\s*)["']([^"'\n]+)["']/g;
const EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".mts", ".cjs", ".jsx"];
const SCRIPT = /\.(?:[cm]?[jt]sx?)$/;

/** The relative module specifiers a script imports ("./x", "../helpers/auth"); packages are left out. */
export function relativeImports(text: string): string[] {
  const out: string[] = [];
  for (const m of maskComments(text).matchAll(IMPORT_FROM)) {
    if (/^\.\.?(?:\/|$)/.test(m[1]) && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The file a relative import names: as is, with a script extension, as a folder's index, or "./x.js" written for x.ts. */
export function resolveImport(fromFile: string, spec: string, exists: (abs: string) => boolean = isFile): string | null {
  const base = resolve(dirname(fromFile), spec);
  const candidates = [base];
  const js = /\.([cm]?)jsx?$/.exec(base);
  if (js) candidates.push(`${base.slice(0, -js[0].length)}.${js[1]}ts`, `${base.slice(0, -js[0].length)}.tsx`);
  candidates.push(...EXTENSIONS.map((ext) => base + ext), ...EXTENSIONS.map((ext) => join(base, `index${ext}`)));
  return candidates.find(exists) ?? null;
}

/** Whether `path` is inside `dir` (not `dir` itself). */
export function isInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * The local files a spec uses, as absolute paths in the order found: its relative imports resolved to files, and
 * theirs in turn (a helper importing the sign-in helper), only where `within` allows (the checkout) and never
 * under node_modules. Editing one of them can change what the spec captures.
 */
export function importedFiles(
  file: string,
  text: string,
  opts: { within: (abs: string) => boolean; read?: (abs: string) => string | null; exists?: (abs: string) => boolean },
): string[] {
  const read = opts.read ?? readOrNull;
  const out: string[] = [];
  const seen = new Set([resolve(file)]);
  const queue: { file: string; text: string }[] = [{ file, text }];
  while (queue.length && out.length < MAX_DEPS) {
    const next = queue.shift() as { file: string; text: string };
    for (const spec of relativeImports(next.text)) {
      const abs = resolveImport(next.file, spec, opts.exists);
      if (!abs || seen.has(abs) || !opts.within(abs) || abs.includes(`${sep}node_modules${sep}`)) continue;
      seen.add(abs);
      out.push(abs);
      if (out.length >= MAX_DEPS) break;
      const body = SCRIPT.test(abs) ? read(abs) : null;
      if (body !== null) queue.push({ file: abs, text: body });
    }
  }
  return out;
}
