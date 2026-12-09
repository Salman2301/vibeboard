// Validation of what people and agents send: text, coordinates, annotations, approvals.
// Every failure is an HttpError(400) with a message fit to show in the composer.
import { HttpError } from "../core/context.ts";
import { newId } from "../core/util.ts";
import type { Annotation, Approval, TargetRef } from "../shared/types.ts";
import { DEFAULT_ANNOTATION_COLOR, parseColor } from "./render.ts";

export const MAX_TEXT_LENGTH = 10_000;
const MAX_ANNOTATIONS = 50;
const MAX_PEN_POINTS = 2_000;
/** Board notes live in board px; anything beyond this is a client bug, not a position. */
const BOARD_LIMIT = 1_000_000;

export const APPROVALS: readonly Approval[] = ["approved", "pending", "rejected"];
export const ANNOTATION_KINDS: readonly Annotation["kind"][] = ["box", "ellipse", "arrow", "line", "pen"];
export const ANNOTATION_STROKES: readonly NonNullable<Annotation["stroke"]>[] = [1, 2, 3];

export function cleanText(value: unknown, what = "Text"): string {
  if (typeof value !== "string") throw new HttpError(400, `${what} must be a string`, "invalid_text");
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (!text) throw new HttpError(400, `${what} is empty`, "invalid_text");
  if (text.length > MAX_TEXT_LENGTH) throw new HttpError(400, `${what} is longer than ${MAX_TEXT_LENGTH} characters`, "invalid_text");
  return text;
}

function finite(value: unknown, axis: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new HttpError(400, `${axis} must be a number`, "invalid_position");
  return value;
}

/** Pins are placed in percent of the screenshot. */
export function pinCoord(value: unknown, axis: "x" | "y"): number {
  const n = finite(value, axis);
  if (n < 0 || n > 100) throw new HttpError(400, `${axis} must be a percent of the screenshot (0 to 100)`, "invalid_position");
  return n;
}

/** Notes are placed in board px. */
export function boardCoord(value: unknown, axis: "x" | "y"): number {
  const n = finite(value, axis);
  if (Math.abs(n) > BOARD_LIMIT) throw new HttpError(400, `${axis} is outside the board`, "invalid_position");
  return n;
}

export function checkApproval(value: unknown): Approval {
  if (typeof value !== "string" || !(APPROVALS as readonly string[]).includes(value)) {
    throw new HttpError(400, `approval must be one of ${APPROVALS.join(", ")}`, "invalid_approval");
  }
  return value as Approval;
}

function annotationPoint(value: unknown): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) throw new HttpError(400, "Annotation points are [x, y] pairs", "invalid_annotation");
  const [x, y] = value.map((v) => finite(v, "Annotation point"));
  // A drag that ends just past the screenshot's edge is still meant for the edge.
  return [Math.max(0, Math.min(100, x)), Math.max(0, Math.min(100, y))];
}

export function checkAnnotations(value: unknown): Annotation[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, "annotations must be a list", "invalid_annotation");
  if (value.length > MAX_ANNOTATIONS) throw new HttpError(400, `At most ${MAX_ANNOTATIONS} annotations per comment`, "invalid_annotation");
  return value.map((raw): Annotation => {
    if (!raw || typeof raw !== "object") throw new HttpError(400, "An annotation must be an object", "invalid_annotation");
    const a = raw as Record<string, unknown>;
    if (typeof a.kind !== "string" || !(ANNOTATION_KINDS as readonly string[]).includes(a.kind)) {
      throw new HttpError(400, `Annotation kind must be one of ${ANNOTATION_KINDS.join(", ")}`, "invalid_annotation");
    }
    const kind = a.kind as Annotation["kind"];
    if (!Array.isArray(a.points)) throw new HttpError(400, "Annotation points must be a list", "invalid_annotation");
    const points = a.points.map(annotationPoint);
    if (kind !== "pen" && points.length !== 2) throw new HttpError(400, `A ${kind} needs exactly two points`, "invalid_annotation");
    if (kind === "pen" && (points.length < 1 || points.length > MAX_PEN_POINTS)) {
      throw new HttpError(400, `A pen stroke needs 1 to ${MAX_PEN_POINTS} points`, "invalid_annotation");
    }
    const color = a.color == null ? DEFAULT_ANNOTATION_COLOR : a.color;
    if (typeof color !== "string" || color.length > 40 || !parseColor(color)) throw new HttpError(400, `Unknown annotation colour ${JSON.stringify(color)}`, "invalid_annotation");
    if (a.stroke != null && !(ANNOTATION_STROKES as readonly unknown[]).includes(a.stroke)) {
      throw new HttpError(400, `Annotation stroke must be one of ${ANNOTATION_STROKES.join(", ")}`, "invalid_annotation");
    }
    const id = typeof a.id === "string" && /^[\w-]{1,64}$/.test(a.id) ? a.id : newId("ann");
    const out: Annotation = { id, kind, points, color };
    if (a.stroke != null) out.stroke = a.stroke as NonNullable<Annotation["stroke"]>;
    return out;
  });
}

/** The element a pin was put on, as the client names it: a shot's element map and an index into it. */
export function checkTargetRef(value: unknown): TargetRef | null {
  if (value == null) return null;
  const ref = value as { mapHash?: unknown; element?: unknown; component?: unknown; depth?: unknown; scope?: unknown };
  if (typeof value !== "object" || typeof ref.mapHash !== "string" || !/^[0-9a-f]{64}$/.test(ref.mapHash)) {
    throw new HttpError(400, "target must name an element map ({mapHash, element})", "invalid_target");
  }
  if (typeof ref.element !== "number" || !Number.isInteger(ref.element) || ref.element < 0) throw new HttpError(400, "target.element must be an element's index", "invalid_target");
  const out: TargetRef = { mapHash: ref.mapHash, element: ref.element };
  // A component pick: an instance of the map's table, or (older maps) a depth in the element's component names.
  if (ref.component != null) {
    if (typeof ref.component !== "number" || !Number.isInteger(ref.component) || ref.component < 0) throw new HttpError(400, "target.component must be an instance of the map's component table", "invalid_target");
    out.component = ref.component;
  }
  if (ref.depth != null) {
    if (typeof ref.depth !== "number" || !Number.isInteger(ref.depth) || ref.depth < 0 || ref.depth > 7) throw new HttpError(400, "target.depth must be 0 to 7 (an index into the element's component names)", "invalid_target");
    out.depth = ref.depth;
  }
  if (out.component !== undefined && out.depth !== undefined) throw new HttpError(400, "Pick the component by target.component or by target.depth, not both", "invalid_target");
  if (ref.scope != null) {
    if (ref.scope !== "instance" && ref.scope !== "type") throw new HttpError(400, 'target.scope must be "instance" or "type"', "invalid_target");
    if (out.component === undefined && out.depth === undefined) throw new HttpError(400, "target.scope needs a component (target.component or target.depth)", "invalid_target");
    out.scope = ref.scope;
  }
  return out;
}
