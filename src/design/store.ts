// The design canvas's frames on disk (docs/plans/design-canvas.md, decisions 4 and 5): one JSON file per frame under
// <home>/projects/<projectId>/design/frames/, written atomically (tmp + rename) and cached in memory, deleted frames
// moved to design/trash/ (the newest TRASH_KEEP kept), canvas renders in design/snapshots/ with the version they show. Every write bumps the
// frame's version and emits design.changed; a write naming a stale version fails with 409 and the current frame.
// Implements DesignService (src/core/context.ts) for the tasks module (Build reads frames, records markBuilt).
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "../core/context.ts";
import type { Ctx, DesignService } from "../core/context.ts";
import {
  DESIGN_PLATFORMS,
  FRAME_ID_PATTERN,
  MAX_FRAMES,
  MAX_FRAME_BYTES,
  defaultDevice,
  designDevice,
  newDesignId,
  screenIdFrom,
  uniqueScreenId,
  walkNodes,
  type DesignBuildInfo,
  type DesignFrame,
  type DesignFrameExport,
  type DesignImportBody,
  type DesignNode,
  type DesignPlatform,
} from "../shared/design.ts";
import { frameToHtml, parseFrameHtml } from "../shared/design-html.ts";
import { DesignValidationError, sanitizeFrameInput } from "../shared/design-validate.ts";
import type { Id } from "../shared/types.ts";

/** Who wrote a frame: the owner in the canvas, or an agent over MCP (with its vibeboard task, when there is one). */
export type DesignWriter = DesignFrame["updatedBy"];

export const OWNER_WRITER: DesignWriter = { kind: "owner", taskId: null };

/** Space between an agent's new frame and the rightmost frame on the canvas. */
export const FRAME_GAP = 120;
/** The largest canvas render a client may store (PUT …/snapshot). */
export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
/** The trash keeps the newest deleted frames: at most this many files… */
export const TRASH_KEEP = 100;
/** …and at most this many bytes in all (a frame file is up to MAX_FRAME_BYTES). */
export const TRASH_MAX_BYTES = 64 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PROJECT_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** A write named a version that is not the frame's current one (or the frame is gone): the 409 carries the frame now. */
export class DesignConflictError extends HttpError {
  current: DesignFrame | null;
  constructor(current: DesignFrame | null) {
    super(409, current ? `The frame changed since the version you edited: it is at version ${current.version} now.` : "The frame was deleted.", "design_conflict");
    this.current = current;
  }
}

/** Run a sanitizer: its DesignValidationError becomes HttpError(400) with the same code. */
export function validated<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof DesignValidationError) throw new HttpError(400, err.message, err.code);
    throw err;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function baseVersionOf(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new HttpError(400, "baseVersion must be a version number or null", "invalid_body");
  return value;
}

/** A frame id from a route or a tool: 404 when it cannot be one. */
function frameIdOf(value: unknown): string {
  if (typeof value !== "string" || !FRAME_ID_PATTERN.test(value)) throw new HttpError(404, "Unknown frame", "unknown_frame");
  return value;
}

export interface DesignStoreOptions {
  /** After every write (frames: id → version, null when deleted): MCP resource updates. */
  onChange?(projectId: Id, frames: Record<string, number | null>): void;
}

/** Import's body (DesignImportBody), plus the frame fields the MCP create tool may set (they win over the HTML's meta). */
export type DesignHtmlInput = DesignImportBody & Partial<Pick<DesignFrame, "screenId" | "route" | "appId" | "start" | "notes" | "kind" | "width" | "height">>;

/** What import returns: the frame and notes about what the HTML lost (unknown icons, dropped links…). */
export interface DesignImportResult {
  frame: DesignFrame;
  warnings: string[];
}

export class DesignStore implements DesignService {
  #ctx: Ctx;
  #opts: DesignStoreOptions;
  #frames = new Map<Id, Map<string, DesignFrame>>();
  /**
   * Frames whose last versions only recorded a build (markBuilt): project/frame → the version before the first of
   * them. A save based on any version since then still applies (the canvas did not see a content change).
   */
  #buildOnlySince = new Map<string, number>();

  constructor(ctx: Ctx, opts: DesignStoreOptions = {}) {
    this.#ctx = ctx;
    this.#opts = opts;
  }

  // ---------------------------------------------------------------- paths and loading

  #dir(projectId: Id): string {
    if (!PROJECT_ID.test(projectId)) throw new HttpError(404, "Project not found.", "not_found");
    return join(this.#ctx.home, "projects", projectId, "design");
  }

  #framePath(projectId: Id, frameId: string): string {
    return join(this.#dir(projectId), "frames", `${frameId}.json`);
  }

  #snapshotPath(projectId: Id, frameId: string, ext: "png" | "json"): string {
    return join(this.#dir(projectId), "snapshots", `${frameId}.${ext}`);
  }

  /** The project's frames, read from disk once and cached. Unreadable files are skipped (and logged), never fatal. */
  #load(projectId: Id): Map<string, DesignFrame> {
    const cached = this.#frames.get(projectId);
    if (cached) return cached;
    const frames = new Map<string, DesignFrame>();
    const dir = join(this.#dir(projectId), "frames");
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      // No frames yet.
    }
    for (const file of names) {
      if (file.endsWith(".tmp")) {
        rmSync(join(dir, file), { force: true }); // a write cut short by a crash
        continue;
      }
      const id = file.replace(/\.json$/, "");
      if (!file.endsWith(".json") || !FRAME_ID_PATTERN.test(id)) continue;
      try {
        frames.set(id, this.#revive(JSON.parse(readFileSync(join(dir, file), "utf8")), id));
      } catch (err) {
        this.#ctx.log.warn("design: skipped an unreadable frame file", { projectId, file, error: err instanceof Error ? err.message : String(err) });
      }
    }
    this.#frames.set(projectId, frames);
    return frames;
  }

  /** A frame from its file, checked like client input (files can be edited by hand); the daemon-owned fields kept. */
  #revive(raw: unknown, id: string): DesignFrame {
    if (!isObject(raw)) throw new Error("not an object");
    const clean = sanitizeFrameInput(raw, { id });
    const now = new Date().toISOString();
    const by = isObject(raw.updatedBy) && (raw.updatedBy.kind === "owner" || raw.updatedBy.kind === "agent") ? { kind: raw.updatedBy.kind, taskId: typeof raw.updatedBy.taskId === "string" ? raw.updatedBy.taskId : null } : OWNER_WRITER;
    const b = raw.build;
    const build: DesignBuildInfo | null =
      isObject(b) && typeof b.taskId === "string" && typeof b.taskNumber === "number" && (b.scope === "ui" || b.scope === "full") && typeof b.at === "string" ? { taskId: b.taskId, taskNumber: b.taskNumber, scope: b.scope, at: b.at } : null;
    return {
      ...clean,
      build,
      updatedBy: by as DesignWriter,
      version: typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version > 0 ? raw.version : 1,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
    };
  }

  #serialize(frame: DesignFrame): string {
    const text = JSON.stringify(frame);
    if (text.length > MAX_FRAME_BYTES) throw new HttpError(400, `The frame is larger than ${Math.round(MAX_FRAME_BYTES / 1_000_000)} MB. Split it into several frames.`, "too_large");
    return text;
  }

  /** Write files atomically: every tmp file first, then the renames (a failed tmp write leaves nothing changed). */
  #writeAll(projectId: Id, files: { path: string; text: string | Buffer }[]): void {
    const staged: { tmp: string; path: string }[] = [];
    try {
      for (const f of files) {
        mkdirSync(join(f.path, ".."), { recursive: true });
        const tmp = `${f.path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
        writeFileSync(tmp, f.text);
        staged.push({ tmp, path: f.path });
      }
    } catch (err) {
      for (const s of staged) rmSync(s.tmp, { force: true });
      this.#ctx.log.error("design: could not write frames", { projectId, error: err instanceof Error ? err.message : String(err) });
      throw new HttpError(500, "Could not save the design. Is the disk full?", "design_write_failed");
    }
    for (const s of staged) renameSync(s.tmp, s.path);
  }

  #emit(projectId: Id, frames: Record<string, number | null>): void {
    if (!Object.keys(frames).length) return;
    this.#ctx.bus.emit({ type: "design.changed", projectId, frames });
    this.#opts.onChange?.(projectId, frames);
  }

  // ---------------------------------------------------------------- reads

  list(projectId: Id): DesignFrame[] {
    return [...this.#load(projectId).values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
  }

  get(projectId: Id, frameId: string): DesignFrame {
    const frame = this.#load(projectId).get(frameIdOf(frameId));
    if (!frame) throw new HttpError(404, "Unknown frame", "unknown_frame");
    return frame;
  }

  /** The frame a name, screen id or frame id names (case-insensitive names), or null. */
  resolve(projectId: Id, ref: string): DesignFrame | null {
    const frames = this.list(projectId);
    const r = ref.trim();
    const lower = r.toLowerCase();
    return (
      frames.find((f) => f.id === r) ??
      frames.find((f) => f.screenId === r) ??
      frames.find((f) => f.name.toLowerCase() === lower) ??
      frames.find((f) => f.screenId === screenIdFrom(r)) ??
      null
    );
  }

  /** A standalone HTML page of the frame (the HTML route and Code's "Open in a new tab"). */
  html(projectId: Id, frameId: string, ids = false): string {
    return frameToHtml(this.get(projectId, frameId), { document: true, ids });
  }

  // ---------------------------------------------------------------- writes

  /** Where an agent's frame goes when it gives no position: right of the rightmost frame, FRAME_GAP apart. */
  placeRight(projectId: Id): { x: number; y: number } {
    let best: DesignFrame | null = null;
    for (const f of this.#load(projectId).values()) if (!best || f.x + f.width > best.x + best.width) best = f;
    return best ? { x: Math.round(best.x + best.width + FRAME_GAP), y: best.y } : { x: 0, y: 0 };
  }

  #taken(frames: Map<string, DesignFrame>, except: string | null): Set<string> {
    const taken = new Set<string>();
    for (const f of frames.values()) if (f.id !== except) taken.add(f.screenId);
    return taken;
  }

  #commit(projectId: Id, frames: Map<string, DesignFrame>, next: DesignFrame[], deleted: string[] = []): void {
    const files = next.map((f) => ({ path: this.#framePath(projectId, f.id), text: this.#serialize(f) }));
    this.#writeAll(projectId, files);
    const trash = join(this.#dir(projectId), "trash");
    for (const id of deleted) {
      try {
        mkdirSync(trash, { recursive: true });
        renameSync(this.#framePath(projectId, id), join(trash, `${id}-${Date.now()}.json`));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      rmSync(this.#snapshotPath(projectId, id, "png"), { force: true });
      rmSync(this.#snapshotPath(projectId, id, "json"), { force: true });
      frames.delete(id);
      this.#buildOnlySince.delete(`${projectId}/${id}`);
    }
    if (deleted.length) pruneTrash(trash);
    for (const f of next) frames.set(f.id, f);
    this.#emit(projectId, Object.fromEntries([...next.map((f) => [f.id, f.version] as const), ...deleted.map((id) => [id, null] as const)]));
  }

  /**
   * A new frame (POST, MCP create, import). A taken id gets a fresh one, a taken screen id a suffix (-2, -3…). `place`:
   * put it right of the rightmost frame instead of its x/y.
   */
  create(projectId: Id, input: unknown, by: DesignWriter, opts: { place?: boolean } = {}): DesignFrame {
    const frames = this.#load(projectId);
    if (frames.size >= MAX_FRAMES) throw new HttpError(400, `A canvas holds at most ${MAX_FRAMES} frames. Delete some first.`, "too_many_frames");
    const clean = validated(() => sanitizeFrameInput(input));
    if (frames.has(clean.id)) {
      clean.id = newDesignId("frm");
      clean.root.id = clean.id;
    }
    clean.screenId = uniqueScreenId(clean.screenId, this.#taken(frames, null));
    if (opts.place) Object.assign(clean, this.placeRight(projectId));
    const now = new Date().toISOString();
    const frame: DesignFrame = { ...clean, build: null, updatedBy: by, version: 1, createdAt: now, updatedAt: now };
    this.#commit(projectId, frames, [frame]);
    return frame;
  }

  /** The next state of one PUT against `frames` (not written). Conflicts throw DesignConflictError. */
  #planPut(projectId: Id, frames: Map<string, DesignFrame>, frameId: string, body: unknown, by: DesignWriter, now: string): DesignFrame {
    if (!isObject(body) || !isObject(body.frame)) throw new HttpError(400, "Expected { frame, baseVersion }", "invalid_body");
    const base = baseVersionOf(body.baseVersion);
    const id = frameIdOf(frameId);
    const clean = validated(() => sanitizeFrameInput(body.frame, { id }));
    const current = frames.get(id) ?? null;
    if (base !== null) {
      if (!current) throw new DesignConflictError(null);
      const since = this.#buildOnlySince.get(`${projectId}/${id}`);
      const buildOnly = since !== undefined && base >= since && base <= current.version;
      if (base !== current.version && !buildOnly) throw new DesignConflictError(current);
    }
    return { ...clean, build: current?.build ?? null, updatedBy: by, version: (current?.version ?? 0) + 1, createdAt: current?.createdAt ?? now, updatedAt: now };
  }

  #checkScreenIds(frames: Map<string, DesignFrame>, next: DesignFrame[], deleted: ReadonlySet<string>): void {
    const owner = new Map<string, string>();
    for (const f of frames.values()) if (!deleted.has(f.id) && !next.some((n) => n.id === f.id)) owner.set(f.screenId, f.id);
    for (const f of next) {
      const other = owner.get(f.screenId);
      if (other && other !== f.id) throw new HttpError(400, `The screen id "${f.screenId}" is taken by another frame.`, "screen_id_taken", { screenId: f.screenId, frameId: other });
      owner.set(f.screenId, f.id);
    }
  }

  /**
   * PUT a frame: replace it when baseVersion is its version, create or overwrite it when baseVersion is null. A stale
   * version (or a deleted frame) throws DesignConflictError; a screen id another frame has, 400 screen_id_taken.
   */
  put(projectId: Id, frameId: string, body: unknown, by: DesignWriter): DesignFrame {
    const frames = this.#load(projectId);
    const frame = this.#planPut(projectId, frames, frameId, body, by, new Date().toISOString());
    if (!frames.has(frame.id) && frames.size >= MAX_FRAMES) throw new HttpError(400, `A canvas holds at most ${MAX_FRAMES} frames. Delete some first.`, "too_many_frames");
    this.#checkScreenIds(frames, [frame], new Set());
    this.#commit(projectId, frames, [frame]);
    this.#buildOnlySince.delete(`${projectId}/${frame.id}`);
    return frame;
  }

  /**
   * Change a frame in place (MCP update and edit tools, import into a frame): `change` edits a copy, which is checked
   * like client input and saved as the next version. Screen ids follow the PUT rule (taken: 400).
   */
  update(projectId: Id, frameId: string, change: (draft: DesignFrame) => void, by: DesignWriter): DesignFrame {
    const current = this.get(projectId, frameId);
    const draft = structuredClone(current);
    change(draft);
    return this.put(projectId, current.id, { frame: draft, baseVersion: current.version }, by);
  }

  /** Delete a frame: its file moves to design/trash/, its snapshot goes. Unknown frame: 404. */
  delete(projectId: Id, frameId: string): void {
    const frames = this.#load(projectId);
    const frame = this.get(projectId, frameId);
    this.#commit(projectId, frames, [], [frame.id]);
  }

  /**
   * Several PUTs and deletes at once, all or nothing: every frame is checked (versions, screen ids, limits) before
   * any file is written. Deleting an unknown frame is a no-op; a frame both put and deleted is refused.
   */
  batch(projectId: Id, body: unknown, by: DesignWriter): { frames: DesignFrame[]; deleted: string[] } {
    if (!isObject(body)) throw new HttpError(400, "Expected { put, delete }", "invalid_body");
    const puts = body.put ?? [];
    const dels = body.delete ?? [];
    if (!Array.isArray(puts) || !Array.isArray(dels) || dels.some((d) => typeof d !== "string")) throw new HttpError(400, "put must be a list of { frame, baseVersion } and delete a list of frame ids", "invalid_body");
    if (puts.length > MAX_FRAMES || dels.length > MAX_FRAMES) throw new HttpError(400, `A batch holds at most ${MAX_FRAMES} frames`, "invalid_body");
    const frames = this.#load(projectId);
    const now = new Date().toISOString();
    const next: DesignFrame[] = [];
    for (const p of puts) {
      if (!isObject(p) || !isObject(p.frame) || typeof p.frame.id !== "string") throw new HttpError(400, "Each put needs a frame with an id", "invalid_body");
      const frame = this.#planPut(projectId, frames, p.frame.id, p, by, now);
      if (next.some((n) => n.id === frame.id)) throw new HttpError(400, `The frame ${frame.id} is in the batch twice`, "invalid_body");
      next.push(frame);
    }
    const deleted = [...new Set(dels as string[])].filter((id) => frames.has(id));
    if (deleted.some((id) => next.some((n) => n.id === id))) throw new HttpError(400, "A frame cannot be saved and deleted in one batch", "invalid_body");
    const count = new Set([...frames.keys(), ...next.map((f) => f.id)]).size - deleted.length;
    if (count > MAX_FRAMES) throw new HttpError(400, `A canvas holds at most ${MAX_FRAMES} frames. Delete some first.`, "too_many_frames");
    this.#checkScreenIds(frames, next, new Set(deleted));
    this.#commit(projectId, frames, next, deleted);
    for (const f of next) this.#buildOnlySince.delete(`${projectId}/${f.id}`);
    return { frames: next, deleted };
  }

  /**
   * A frame made from HTML (parseFrameHtml), or with `frameId` an existing frame's content replaced by it (its meta
   * stays). data-link-to may name frames by name or screen id. The body's fields win over the meta the HTML carries
   * (data-name, data-screen-id…); new frames without x/y go right of the rightmost frame.
   */
  importHtml(projectId: Id, body: unknown, by: DesignWriter): DesignImportResult {
    if (!isObject(body) || typeof body.html !== "string") throw new HttpError(400, "html is required", "invalid_body");
    const b = body as unknown as DesignHtmlInput;
    const resolveLink = (ref: string) => this.resolve(projectId, ref)?.id ?? null;
    const parsed = validated(() => parseFrameHtml(b.html, { resolveLink }));
    if (b.frameId !== undefined && b.frameId !== null) {
      const frame = this.update(
        projectId,
        String(b.frameId),
        (draft) => {
          draft.root = { ...draft.root, style: parsed.style, children: parsed.children };
        },
        by,
      );
      return { frame, warnings: parsed.warnings };
    }
    const meta = parsed.meta;
    const given = <T>(v: T | null | undefined): v is T => v !== undefined && v !== null;
    const device = designDevice(b.device !== undefined ? b.device : (meta.device ?? null));
    const platform: DesignPlatform = (DESIGN_PLATFORMS as readonly unknown[]).includes(b.platform) ? (b.platform as DesignPlatform) : (device?.platform ?? meta.platform ?? "web");
    const width = given(b.width) ? b.width : (device?.width ?? meta.width);
    const height = given(b.height) ? b.height : (device?.height ?? meta.height);
    const preset = device ?? (width && height ? null : defaultDevice(platform));
    const hasXY = typeof b.x === "number" && typeof b.y === "number";
    const input = {
      name: typeof b.name === "string" && b.name.trim() ? b.name : (meta.name ?? "Imported frame"),
      kind: b.kind ?? meta.kind ?? "screen",
      platform,
      device: preset?.id ?? null,
      width: width ?? preset?.width,
      height: height ?? preset?.height,
      screenId: given(b.screenId) && b.screenId !== "" ? b.screenId : meta.screenId,
      route: given(b.route) ? b.route : (meta.route ?? null),
      appId: given(b.appId) ? b.appId : (meta.appId ?? null),
      start: given(b.start) ? b.start : (meta.start ?? false),
      notes: given(b.notes) ? b.notes : (meta.notes ?? ""),
      x: hasXY ? b.x : 0,
      y: hasXY ? b.y : 0,
      root: { type: "box", name: "Frame", tag: "div", style: parsed.style, children: parsed.children },
    };
    const frame = this.create(projectId, input, by, { place: !hasXY });
    return { frame, warnings: parsed.warnings };
  }

  /** Store the canvas's PNG render of a frame and the version it shows. */
  putSnapshot(projectId: Id, frameId: string, version: number, png: Buffer): void {
    const frame = this.get(projectId, frameId);
    if (!Number.isInteger(version) || version < 1 || version > frame.version) throw new HttpError(400, "version must be a version the frame has had", "invalid_version");
    if (png.length > MAX_SNAPSHOT_BYTES) throw new HttpError(413, "The render is larger than 8 MB", "too_large");
    if (png.length < PNG_SIGNATURE.length || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new HttpError(400, "Expected a PNG image", "invalid_png");
    this.#writeAll(projectId, [
      { path: this.#snapshotPath(projectId, frame.id, "png"), text: png },
      { path: this.#snapshotPath(projectId, frame.id, "json"), text: JSON.stringify({ version }) },
    ]);
  }

  async snapshot(projectId: Id, frameId: string): Promise<Buffer | null> {
    let frame: DesignFrame;
    try {
      frame = this.get(projectId, frameId);
    } catch {
      return null;
    }
    const metaPath = this.#snapshotPath(projectId, frame.id, "json");
    if (!existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(await readFile(metaPath, "utf8")) as { version?: unknown };
      if (meta.version !== frame.version) return null;
      return await readFile(this.#snapshotPath(projectId, frame.id, "png"));
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- Build

  exportFrames(projectId: Id, frameIds: readonly string[]): DesignFrameExport[] {
    const frames = this.#load(projectId);
    const named = (to: string): string => {
      if (to === "back") return "back";
      const target = frames.get(to);
      // "Home (@home)": the build prompt asks agents to mention screens as @screen-id, which the board links.
      return target ? `${target.name} (@${target.screenId})` : `${to} (missing frame)`;
    };
    return frameIds.map((id) => {
      const frame = this.get(projectId, id);
      const links: DesignFrameExport["links"] = [];
      const specs: DesignFrameExport["specs"] = [];
      const components = new Set<string>();
      for (const { node } of walkNodes(frame.root)) {
        if (node.link) links.push({ from: node.name, nodeId: node.id, to: named(node.link.to), transition: node.link.transition });
        if (node.spec) specs.push({ nodeId: node.id, name: node.name, spec: node.spec, component: node.component ?? null });
        if (node.component) components.add(node.component);
      }
      return {
        id: frame.id,
        name: frame.name,
        kind: frame.kind,
        platform: frame.platform,
        device: frame.device,
        width: frame.width,
        height: frame.height,
        screenId: frame.screenId,
        appId: frame.appId,
        route: frame.route,
        start: frame.start,
        notes: frame.notes,
        html: frameToHtml(frame, { document: true, ids: false }),
        links,
        specs,
        components: [...components],
        version: frame.version,
      };
    });
  }

  markBuilt(projectId: Id, frameIds: readonly string[], build: DesignBuildInfo): void {
    const frames = this.#load(projectId);
    const next: DesignFrame[] = [];
    for (const id of new Set(frameIds)) {
      const frame = frames.get(id);
      if (!frame) continue;
      const key = `${projectId}/${id}`;
      if (!this.#buildOnlySince.has(key)) this.#buildOnlySince.set(key, frame.version);
      next.push({ ...frame, build: { taskId: build.taskId, taskNumber: build.taskNumber, scope: build.scope, at: build.at }, version: frame.version + 1 });
    }
    if (next.length) this.#commit(projectId, frames, next);
  }
}

/**
 * Trims a project's design trash to the newest TRASH_KEEP files and TRASH_MAX_BYTES (newest by the time in the file
 * name, `<frameId>-<ms>.json`), so a create/delete loop cannot fill the disk.
 */
export function pruneTrash(trash: string): void {
  let names: string[];
  try {
    names = readdirSync(trash).filter((n) => n.endsWith(".json"));
  } catch {
    return;
  }
  const stamp = (name: string): number => Number(name.slice(name.lastIndexOf("-") + 1, -".json".length)) || 0;
  names.sort((a, b) => stamp(b) - stamp(a));
  let bytes = 0;
  names.forEach((name, i) => {
    const path = join(trash, name);
    try {
      bytes += statSync(path).size;
      if (i >= TRASH_KEEP || bytes > TRASH_MAX_BYTES) rmSync(path, { force: true });
    } catch {
      /* gone meanwhile */
    }
  });
}

/** Every node of a frame with its id: for agents that address nodes. */
export function nodeIndex(root: DesignNode): Map<string, DesignNode> {
  const index = new Map<string, DesignNode>();
  for (const { node } of walkNodes(root)) index.set(node.id, node);
  return index;
}
