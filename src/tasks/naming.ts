// Names vibeboard gives to task refs, branches, titles and messages.
import type { Annotation, ComponentTarget, ElementTarget, ModelSelection } from "../shared/types.ts";
import { parseVariant } from "../shared/variants.ts";

export const taskRefPrefix = (taskId: string): string => `refs/vibeboard/tasks/${taskId}/`;
export const forkRef = (taskId: string): string => `${taskRefPrefix(taskId)}fork`;
export const tryRef = (taskId: string, n: number): string => `${taskRefPrefix(taskId)}${n}`;
export const wipRef = (taskId: string): string => `${taskRefPrefix(taskId)}wip`;
export const finalRef = (taskId: string): string => `${taskRefPrefix(taskId)}final`;

/** A ref-safe slug: lowercase, [a-z0-9-], no leading/trailing dashes, at most 40 chars. */
export function refSlug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/g, "") || "task"
  );
}

/** git's rules for a branch name, roughly: no spaces, "..", "//", "@{", control characters or a leading "-". */
export const isBranchName = (name: string): boolean => /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[^\s~^:?*[\\\x00-\x1f]+$/.test(name);

export const taskBranch = (slug: string, number: number): string => `vibeboard/${refSlug(slug)}-${number}`;
export const prBranch = (number: number, n: number): string => `vibeboard/task-${number}-try${n}`;

export const firstLine = (text: string, max: number): string => {
  const line = text.trim().split("\n").find((l) => l.trim())?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

export const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : "");

/**
 * A screen as a mention, on a device when it names one: `@home`, `@home@mobile` (the board links both). A role
 * variant (src/shared/variants.ts) says its role in words after it: `@home as member`, `@home@tablet as member`.
 */
export function screenMention(screenId: string, device?: string | null): string {
  const variant = parseVariant(device ?? "");
  return `@${screenId}${variant.device ? `@${variant.device}` : ""}${variant.role ? ` as ${variant.role}` : ""}`;
}

/** A screen on one device, as a map key: each device of a screen has its own shots and versions (role variants too). */
export const onDevice = (s: { screenId: string; device: string }): string => `${s.screenId}\0${s.device}`;

/**
 * A file name part for a shot's device: "" for the app's primary device (names stay as before devices); a role
 * variant adds its role (`@tablet-as-member`, `-as-member` on the primary device).
 */
export function deviceSuffix(device: string | null | undefined): string {
  const variant = parseVariant(device ?? "");
  return `${variant.device ? `@${variant.device}` : ""}${variant.role ? `-as-${variant.role}` : ""}`;
}

/**
 * Where a variant is, in words, for prompts and notes: " on mobile", " on desktop as member", " as member" (an app
 * with one device), "" for the only device as the flow's own role. `device` is the device as prompts name it.
 */
export const variantWhere = (device: string | null | undefined, role: string | null | undefined): string => `${device ? ` on ${device}` : ""}${role ? ` as ${role}` : ""}`;

const pct = (n: number): string => `${Math.round(n * 10) / 10}%`;
const point = ([x, y]: [number, number]): string => `${pct(x)} across, ${pct(y)} down`;

function region(x: number, y: number): string {
  const v = y < 33.4 ? "top" : y > 66.6 ? "bottom" : "middle";
  const h = x < 33.4 ? "left" : x > 66.6 ? "right" : "center";
  return v === "middle" && h === "center" ? "center" : `${v} ${h}`.replace("middle ", "").replace(" center", "");
}

/** "80.8% across, 24.1% down the screenshot (top right)" */
export function pinWhere(x: number, y: number): string {
  return `${point([x, y])} the screenshot (${region(x, y)})`;
}

/** An annotation in words, for agents that read the prompt before the image. */
export function describeAnnotation(a: Annotation): string {
  const pts = a.points;
  if (a.kind === "box" && pts.length >= 2) return `a box from ${point(pts[0])} to ${point(pts[1])}`;
  if (a.kind === "arrow" && pts.length >= 2) return `an arrow from ${point(pts[0])} pointing at ${point(pts[1])}`;
  if (!pts.length) return "a mark";
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return `a freehand mark between ${pct(Math.min(...xs))} and ${pct(Math.max(...xs))} across, ${pct(Math.min(...ys))} and ${pct(Math.max(...ys))} down`;
}

const clip = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * The element a pin is on, in one line for agents (about 100 tokens): selector, what it is, the React
 * components around it (outermost first), the approximate source and a few computed styles.
 */
/**
 * The React component a comment is about, in one line for agents: its name, where it renders its JSX, its owner
 * chain (outermost first) and how many elements of the screenshot it covers. "" when there is none.
 */
export function describeComponent(c: ComponentTarget | null | undefined): string {
  if (!c) return "";
  const parts = [c.scope === "type" ? `${c.name} (every instance)` : c.name];
  if (c.source) parts.push(`source ${c.source}`);
  if (c.chain.length > 1) parts.push(`in ${componentChain(c)}`);
  parts.push(`${c.instanceCount} element${c.instanceCount === 1 ? "" : "s"} on this screen`);
  return parts.join(" · ");
}

/** The component's owner chain, outermost first, ending with it: "App > Results > StatCard". */
export function componentChain(c: ComponentTarget): string {
  return c.chain
    .slice(0, 8)
    .map((o) => clip(o.name, 60))
    .reverse()
    .join(" > ");
}

export function describeElement(target: ElementTarget | null | undefined): string {
  if (!target) return "";
  const label = target.name ?? target.text;
  const what = [target.tag, target.role && target.role !== target.tag ? `role ${target.role}` : null, label ? `"${clip(label, 60)}"` : null, target.testId ? `testid ${target.testId}` : null];
  const parts = [`\`${clip(target.selector, 120)}\``, what.filter(Boolean).join(" ")];
  if (target.component.length) parts.push(`component ${target.component.slice(0, 3).reverse().join(" > ")}`);
  if (target.source) parts.push(`source ${target.source}`);
  const styles = Object.entries(target.styles).slice(0, 5).map(([k, v]) => `${k}: ${clip(v, 40)}`);
  if (styles.length) parts.push(styles.join("; "));
  return parts.join(" · ");
}

export const modelKey = (m: ModelSelection | null): string => (m ? `${m.instanceId}/${m.model}` : "");
