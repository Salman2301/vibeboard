// The design JSON that copy and paste put on the system clipboard (so a paste in another vibeboard tab works), and the
// check every paste runs on it. Anything can write the system clipboard (another app, a web page, an agent's output),
// so frames and nodes go through the daemon's own sanitizers (tags, styles, URLs, SVG) before they reach the canvas.
// Pure, so the unit tests can import it.
import type { DesignFrame, DesignNode } from "../../../src/shared/design.ts";
import { sanitizeFrameInput, sanitizeNode } from "../../../src/shared/design-validate.ts";

export const CLIPBOARD_MARKER = "vibeboard-design/1";

export interface ClipboardPayload {
  marker: typeof CLIPBOARD_MARKER;
  frames: DesignFrame[];
  nodes: DesignNode[];
}

/** The design JSON in clipboard text, sanitized; what the sanitizers refuse is left out. Null when it is not ours or nothing is left. */
export function parsePayload(text: string): ClipboardPayload | null {
  if (!text.includes(CLIPBOARD_MARKER)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const p = raw as { marker?: unknown; frames?: unknown; nodes?: unknown };
  if (p.marker !== CLIPBOARD_MARKER || !Array.isArray(p.frames) || !Array.isArray(p.nodes)) return null;
  const frames = p.frames.map(safeFrame).filter((f): f is DesignFrame => f !== null);
  const nodes = p.nodes.map(safeNode).filter((n): n is DesignNode => n !== null);
  return frames.length || nodes.length ? { marker: CLIPBOARD_MARKER, frames, nodes } : null;
}

function safeFrame(input: unknown): DesignFrame | null {
  try {
    const frame = sanitizeFrameInput(input);
    const now = new Date().toISOString();
    return { ...frame, build: null, updatedBy: { kind: "owner", taskId: null }, version: 0, createdAt: now, updatedAt: now };
  } catch {
    return null;
  }
}

function safeNode(input: unknown): DesignNode | null {
  try {
    return sanitizeNode(input);
  } catch {
    return null;
  }
}
