// MCP tools and the resource of the design canvas (docs/plans/design-canvas.md, "MCP tools"). The AI designer (a
// `design` thread) and external agents draw frames as HTML with these; design_guide teaches the HTML rules, the
// device presets, the icon names and the project's design system. Writes take task_id and record it as updatedBy.
import type { Ctx, McpCallCtx, McpContent, McpRegistry, McpToolResult } from "../core/context.ts";
import { DESIGN_ICON_NAMES } from "../shared/design-icons.ts";
import {
  DESIGN_DEVICES,
  DESIGN_FRAME_KINDS,
  DESIGN_PLATFORMS,
  DESIGN_STYLE_PROPS,
  DESIGN_TRANSITIONS,
  FRAME_ID_PATTERN,
  MAX_FRAMES,
  MAX_NODES_PER_FRAME,
  countNodes,
  designDevice,
  findNode,
  findParent,
  walkNodes,
  type DesignFrame,
  type DesignLink,
  type DesignNode,
  type DesignStyle,
} from "../shared/design.ts";
import { DESIGN_RESET_CSS, frameToHtml, parseDesignHtml, parseFrameHtml } from "../shared/design-html.ts";
import { camelToCss, cssToCamel, sanitizeSpec } from "../shared/design-validate.ts";
import type { DesignSystem, Id, Project } from "../shared/types.ts";
import { launchBuildThread } from "./launch.ts";
import { DesignConflictError, validated, type DesignStore, type DesignWriter } from "./store.ts";

export const designUri = (slug: string): string => `vibeboard://p/${slug}/design`;

function ok(summary: string, data: Record<string, unknown>, extra: McpContent[] = []): McpToolResult {
  return { content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }, ...extra], structuredContent: data };
}

function guarded(handler: (args: Record<string, unknown>, mc: McpCallCtx) => Promise<McpToolResult>) {
  return async (args: Record<string, unknown>, mc: McpCallCtx): Promise<McpToolResult> => {
    try {
      return await handler(args ?? {}, mc);
    } catch (error) {
      if (error instanceof DesignConflictError) return { isError: true, content: [{ type: "text", text: `${error.message} Read the frame again (design_read_frame) and redo the change.` }] };
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Frame fields an agent sees in lists. */
export function frameSummary(f: DesignFrame) {
  return {
    id: f.id,
    name: f.name,
    kind: f.kind,
    platform: f.platform,
    device: f.device,
    size: `${f.width}x${f.height}`,
    position: `${f.x},${f.y}`,
    screenId: f.screenId,
    route: f.route,
    appId: f.appId,
    start: f.start || undefined,
    nodes: countNodes(f.root),
    build: f.build ? { task: f.build.taskNumber, taskId: f.build.taskId, scope: f.build.scope, at: f.build.at } : null,
    updatedBy: f.updatedBy.kind === "agent" ? `agent${f.updatedBy.taskId ? ` (task ${f.updatedBy.taskId})` : ""}` : "owner",
    version: f.version,
    updatedAt: f.updatedAt,
  };
}

/** A frame's prototype links and Build annotations, in words. */
function wiring(store: DesignStore, projectId: Id, frame: DesignFrame) {
  const frames = new Map(store.list(projectId).map((f) => [f.id, f]));
  const links: { node: string; name: string; to: string; transition: string }[] = [];
  const specs: { node: string; name: string; role?: string; action?: string; data?: string; notes?: string; component?: string }[] = [];
  for (const { node } of walkNodes(frame.root)) {
    if (node.link) {
      const target = node.link.to === "back" ? null : frames.get(node.link.to);
      links.push({ node: node.id, name: node.name, to: node.link.to === "back" ? "back" : target ? `${target.name} (${target.id})` : `${node.link.to} (missing)`, transition: node.link.transition });
    }
    if (node.spec || node.component) specs.push({ node: node.id, name: node.name, ...(node.spec ?? {}), ...(node.component ? { component: node.component } : {}) });
  }
  return { links, specs };
}

// ---------------------------------------------------------------- the guide

const DEVICE_LINES = DESIGN_DEVICES.map(
  (d) => `- ${d.id}: ${d.label}, ${d.platform}, ${d.width}x${d.height}${d.safeTop ? `, safe area top ${d.safeTop}px bottom ${d.safeBottom ?? 0}px` : ""}`,
).join("\n");

const RULES = `# Designing on the vibeboard canvas

Each frame is one screen of an app, written as HTML. The canvas renders it as real DOM (what you write is what the
owner sees), Play clicks through the links, and Build hands the HTML and its annotations to a coding agent that
writes the real screens, API and database.

## The HTML rules
1. One root element per frame, sized to the device: <div style="width: 402px; height: 874px; ...">. Its style is the
   frame's background, padding and layout. Never put margin or position on the root.
2. Inline styles only (style="..."). No <style>, no class (Tailwind classes are ignored), no <script>, no event
   handlers. Unknown CSS properties are dropped.
3. Set font-size, font-weight, line-height and color explicitly on text. The CSS reset below takes away browser
   defaults: h1-h6, p, buttons and inputs inherit the font. Use px for sizes.
4. Lay out with flexbox: display: flex; flex-direction; gap; padding; align-items; justify-content; flex: 1. That is
   the canvas's auto layout. Use position: absolute (left, top, width, height in px) only for floating things:
   badges, floating buttons, overlays. Its parent box becomes position: relative.
5. Real content: real names, numbers, dates, prices and copy that fit the product. No lorem ipsum, no "Item 1".
   Design every state the screen needs as its own frame when it matters (empty, error, loading).
6. Icons: <svg data-icon="NAME" width="20" height="20" style="color: #111111"></svg>. They are 24x24 stroked line
   icons; color sets the stroke, stroke-width="1.5" the weight. Only the names listed below exist.
7. Images: <img src="https://..." alt="..." style="width: 100%; height: 180px; object-fit: cover">. https only
   (https://images.unsplash.com/photo-...?w=800&q=80 works well). Other svg is kept as sanitized geometry (path, rect,
   circle, line, polyline, polygon, g, gradients): good for charts and illustrations.
8. Phones: keep content out of the safe areas (status bar and home indicator): pad the root's top and bottom by the
   device's safe area below. Tab bars sit at the bottom, above the home indicator.
9. Text is <p>, <span>, <h1>-<h6>, <label>, <a>, <li>; <strong>, <em>, <a> and <br> inside a text become styled runs.
   A <div> holding only text becomes a paragraph. Buttons: <button style="..."><span>Label</span></button> or with an
   icon and a span inside a flex button.
10. Forms: <input placeholder="Email" style="...">, <textarea>, <select>. They show their placeholder or value.

## What Build reads (data-* attributes on any element)
- data-name="Habit card": the layer name the owner sees.
- data-link-to="Settings": tapping goes to that frame (its name, screen id or frame id), or "back".
  data-link-transition="push" | "modal" | "fade" | "none" (default push). Build turns links into navigation and
  Play follows them. A link to a frame that does not exist yet is dropped: create every frame first, then wire the
  links with design_edit_nodes (link_to).
- data-role="list": what the element is (button, list, form, tab bar, chart...).
- data-action="Create the habit (POST /api/habits) and go back": what it does.
- data-data="habits[] from the database: name, color, streak, done today": what data it shows.
- data-notes="Empty state: ...": states, validation, rules.
- data-component="Button": it stands for this project component (listed below); Build uses the real component.
Frame-level facts (screen id, route, notes for the whole screen, the start screen) are arguments of
design_create_frame and design_update_frame.

## Workflow
1. Read this guide and design_list_frames. 2. design_create_frame once per screen (name, html, platform, device,
screen_id, route, notes); frames are placed side by side. 3. Wire the links and annotate data and actions.
4. design_read_frame shows the frame's HTML with data-id on every element and, once the canvas has rendered it, a
picture: look at it and fix what looks off. 5. Small fixes: design_edit_nodes (text, style, insert or replace html by
node id). Big changes: design_update_frame with new html (data-id attributes keep nodes and their links).

## Example (iPhone 16 Pro)
<div style="width: 402px; height: 874px; background: #f6f6f4; display: flex; flex-direction: column; padding: 62px 20px 34px; gap: 16px; font-family: Inter">
  <div style="display: flex; align-items: center; justify-content: space-between">
    <h1 style="font-size: 28px; font-weight: 700; line-height: 34px; color: #111">Today</h1>
    <button data-link-to="New habit" data-action="Open the new habit form" style="width: 36px; height: 36px; border-radius: 18px; background: #111; color: #fff; display: flex; align-items: center; justify-content: center"><svg data-icon="plus" width="20" height="20"></svg></button>
  </div>
  <div data-role="list" data-data="Today's habits from the database: name, color, done" style="display: flex; flex-direction: column; gap: 8px">
    <div style="display: flex; align-items: center; gap: 12px; padding: 14px 16px; background: #fff; border-radius: 14px">
      <div style="width: 10px; height: 10px; border-radius: 5px; background: #34c759"></div>
      <span style="flex: 1; font-size: 16px; font-weight: 500; color: #111">Drink 2 l of water</span>
      <svg data-icon="check-circle" width="22" height="22" style="color: #34c759"></svg>
    </div>
  </div>
</div>`;

function tokenLines(ds: DesignSystem | null): string {
  if (!ds || (!ds.tokens.length && !ds.components.length)) return "No design system was found in the repository: choose a calm palette and type scale and use it consistently.";
  const groups: Record<string, string[]> = {};
  for (const t of ds.tokens) (groups[t.group] ??= []).push(`${t.name}: ${t.value}`);
  const lines: string[] = ["Use these values (write the value itself in styles: the canvas has no CSS variables)."];
  for (const [group, list] of Object.entries(groups)) lines.push(`- ${group}: ${list.slice(0, 60).join("; ")}${list.length > 60 ? ` (+${list.length - 60} more)` : ""}`);
  if (ds.components.length) lines.push(`- components (data-component): ${ds.components.slice(0, 120).map((c) => c.name).join(", ")}`);
  return lines.join("\n");
}

async function designSystemOf(ctx: Ctx, projectId: Id): Promise<DesignSystem | null> {
  const read = ctx.services.board?.designSystem;
  if (!read) return null;
  try {
    return await Promise.race([read.call(ctx.services.board, projectId), new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000).unref?.())]);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- node edits

const POSITIONS = ["before", "after", "first", "last"] as const;

interface NodeEdit {
  node_id?: unknown;
  text?: unknown;
  style?: unknown;
  name?: unknown;
  html?: unknown;
  insert_html?: unknown;
  position?: unknown;
  delete?: unknown;
  link_to?: unknown;
  link_transition?: unknown;
  spec?: unknown;
  component?: unknown;
  hidden?: unknown;
}

function mergeStyle(node: DesignNode, patch: unknown): void {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("style must be an object of CSS properties");
  // Numbers stay numbers here: the save's sanitizeStyle makes them px (or unitless for opacity, fontWeight…).
  const next: Record<string, unknown> = { ...node.style };
  for (const [rawKey, value] of Object.entries(patch as Record<string, unknown>)) {
    const key = rawKey.includes("-") ? cssToCamel(rawKey) : rawKey;
    if (value === "" || value === null) delete next[key];
    else if (typeof value === "string" || typeof value === "number") next[key] = value;
  }
  node.style = next as DesignStyle;
}

/** Apply one edit to the draft frame; throws on an unknown node or a bad edit (the whole call then saves nothing). */
function applyEdit(store: DesignStore, projectId: Id, draft: DesignFrame, edit: NodeEdit): string {
  const id = str(edit.node_id);
  if (!id) throw new Error("Each edit needs node_id (design_read_frame shows them as data-id).");
  const node = findNode(draft.root, id);
  if (!node) throw new Error(`No node ${id} in ${draft.name}: design_read_frame shows the node ids.`);
  const parent = findParent(draft.root, id);
  const isRoot = node === draft.root;
  const taken = (except?: DesignNode) => {
    const skip = new Set(except ? [...walkNodes(except)].map((w) => w.node.id) : []);
    return [...walkNodes(draft.root)].map((w) => w.node.id).filter((n) => !skip.has(n));
  };
  const resolveLink = (ref: string) => store.resolve(projectId, ref)?.id ?? null;
  const done: string[] = [];

  if (edit.delete === true) {
    if (isRoot || !parent?.children) throw new Error("The frame's root cannot be deleted: use design_delete_frame.");
    parent.children = parent.children.filter((c) => c.id !== id);
    return "deleted";
  }
  if (typeof edit.html === "string") {
    if (isRoot) throw new Error("To replace the whole frame, use design_update_frame with html.");
    const parsed = validated(() => parseDesignHtml(edit.html as string, { resolveLink, takenIds: taken(node), existingNodes: countNodes(draft.root) - countNodes(node) }));
    if (parsed.nodes.length === 1 && !(edit.html as string).includes(`data-id="${parsed.nodes[0]?.id}"`)) (parsed.nodes[0] as DesignNode).id = id;
    const kids = parent?.children ?? [];
    const at = kids.findIndex((c) => c.id === id);
    kids.splice(at, 1, ...parsed.nodes);
    done.push(`replaced with ${parsed.nodes.length} node(s)${parsed.warnings.length ? ` (${parsed.warnings.join(" ")})` : ""}`);
    return done.join(", ");
  }
  if (typeof edit.insert_html === "string") {
    const position = (POSITIONS as readonly unknown[]).includes(edit.position) ? (edit.position as (typeof POSITIONS)[number]) : node.type === "box" ? "last" : "after";
    const parsed = validated(() => parseDesignHtml(edit.insert_html as string, { resolveLink, takenIds: taken(), existingNodes: countNodes(draft.root) }));
    if (position === "first" || position === "last") {
      if (node.type !== "box") throw new Error(`${node.name} is not a box: insert before or after it instead.`);
      node.children ??= [];
      if (position === "first") node.children.unshift(...parsed.nodes);
      else node.children.push(...parsed.nodes);
    } else {
      if (isRoot || !parent?.children) throw new Error("Insert inside the frame's root (position first or last).");
      const at = parent.children.findIndex((c) => c.id === id);
      parent.children.splice(position === "before" ? at : at + 1, 0, ...parsed.nodes);
    }
    done.push(`inserted ${parsed.nodes.map((n) => n.id).join(", ")} ${position}${parsed.warnings.length ? ` (${parsed.warnings.join(" ")})` : ""}`);
  }
  if (typeof edit.text === "string") {
    const target = node.type === "text" ? node : node.type === "box" && node.children?.length === 1 && node.children[0]?.type === "text" ? node.children[0] : node.type === "box" && !node.children?.length ? node : null;
    if (!target) throw new Error(`${node.name} holds no text: edit one of its text children.`);
    target.text = edit.text;
    delete target.spans;
    done.push("text");
  }
  if (edit.style !== undefined) {
    mergeStyle(node, edit.style);
    done.push("style");
  }
  if (typeof edit.name === "string" && edit.name.trim()) {
    node.name = edit.name;
    done.push("name");
  }
  if (edit.link_to !== undefined) {
    const to = str(edit.link_to);
    if (!to) node.link = null;
    else {
      const target = to === "back" ? "back" : FRAME_ID_PATTERN.test(to) ? store.get(projectId, to).id : resolveLink(to);
      if (!target) throw new Error(`No frame "${to}" to link to: design_list_frames lists them.`);
      const transition = (DESIGN_TRANSITIONS as readonly unknown[]).includes(edit.link_transition) ? (edit.link_transition as DesignLink["transition"]) : (node.link?.transition ?? "push");
      node.link = { to: target, transition };
    }
    done.push("link");
  }
  if (edit.spec !== undefined) {
    node.spec = edit.spec === null ? null : sanitizeSpec({ ...(node.spec ?? {}), ...(edit.spec as object) });
    done.push("spec");
  }
  if (edit.component !== undefined) {
    node.component = str(edit.component) ?? null;
    done.push("component");
  }
  if (typeof edit.hidden === "boolean") {
    node.hidden = edit.hidden;
    done.push(edit.hidden ? "hidden" : "shown");
  }
  if (!done.length) throw new Error(`The edit of ${id} changes nothing: give text, style, name, html, insert_html, delete, link_to, spec, component or hidden.`);
  return done.join(", ");
}

// ---------------------------------------------------------------- registration

export function registerDesignMcp(ctx: Ctx, mcp: McpRegistry, store: DesignStore): void {
  const projectArg = { type: "string", description: "Project slug or id. Default: the project of the current directory." };
  const taskArg = { type: "string", description: "Your vibeboard task id, when a vibeboard thread is calling (recorded as the frame's author)." };
  const frameArg = { type: "string", description: "Frame id (frm_…), or its name or screen id." };
  const platformArg = { type: "string", enum: [...DESIGN_PLATFORMS], description: "web, ios or android." };
  const deviceArg = { type: "string", enum: DESIGN_DEVICES.map((d) => d.id), description: "A device preset: sets the size (design_guide lists them)." };

  const writer = (args: Record<string, unknown>, mc: McpCallCtx, project: Project): DesignWriter => {
    let taskId: Id | null = null;
    try {
      const task = mc.task(args.task_id);
      if (task && task.projectId === project.id) taskId = task.id;
    } catch {
      // An unknown task id: the write is still the agent's.
    }
    return { kind: "agent", taskId };
  };

  const frameOf = (projectId: Id, ref: unknown): DesignFrame => {
    const r = str(ref);
    if (!r) throw new Error("frame_id is required (design_list_frames lists the frames).");
    if (FRAME_ID_PATTERN.test(r)) return store.get(projectId, r);
    const frame = store.resolve(projectId, r);
    if (!frame) throw new Error(`No frame "${r}": design_list_frames lists the frames.`);
    return frame;
  };

  mcp.tool({
    name: "design_guide",
    title: "Design canvas guide",
    description:
      "How to design screens on vibeboard's design canvas: the HTML rules (one root sized to the device, inline styles, flex layouts, real content), the data-* attributes Build reads, the device presets, the icon names, the CSS reset, the project's design tokens and components, and the frames already on the canvas. Call it before drawing.",
    inputSchema: { type: "object", properties: { project: projectArg } },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const ds = await designSystemOf(ctx, project.id);
      const frames = store.list(project.id);
      const text = [
        RULES,
        `## Device presets (device argument)\n${DEVICE_LINES}`,
        `## Icon names (data-icon)\n${DESIGN_ICON_NAMES.join(", ")}`,
        `## CSS properties kept\n${DESIGN_STYLE_PROPS.map(camelToCss).join(", ")}`,
        `## The CSS reset (the canvas, Play and the export all use it)\n${DESIGN_RESET_CSS}`,
        `## ${project.name}'s design system\n${tokenLines(ds)}`,
        `## Frames on the canvas (${frames.length} of at most ${MAX_FRAMES})\n${frames.length ? frames.map((f) => `- ${f.name} (${f.id}): ${f.kind}, ${f.platform}${f.device ? ` ${f.device}` : ""} ${f.width}x${f.height}, screen id ${f.screenId}${f.route ? `, route ${f.route}` : ""}`).join("\n") : "None yet."}`,
      ].join("\n\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { devices: DESIGN_DEVICES, icons: DESIGN_ICON_NAMES, frames: frames.map(frameSummary), designSystem: ds ? { tokens: ds.tokens.map((t) => ({ name: t.name, value: t.value, group: t.group })), components: ds.components.map((c) => c.name) } : null },
      };
    }),
  });

  mcp.tool({
    name: "design_list_frames",
    title: "List design frames",
    description: "Every frame on the project's design canvas: id, name, kind (screen, component, note), platform, device, size, position, screen id, route, node count, last build and who wrote it last.",
    inputSchema: { type: "object", properties: { project: projectArg } },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const frames = store.list(project.id).map(frameSummary);
      return ok(`${frames.length} frame${frames.length === 1 ? "" : "s"} on ${project.name}'s canvas.`, { frames });
    }),
  });

  mcp.tool({
    name: "design_read_frame",
    title: "Read a design frame",
    description:
      "One frame as HTML with data-id on every element (use those ids with design_edit_nodes), its notes, prototype links and Build annotations, and the canvas's latest render of it as an image when the render shows the current version.",
    inputSchema: { type: "object", properties: { project: projectArg, frame_id: frameArg, include_image: { type: "boolean", description: "Attach the latest render (default true)." } }, required: ["frame_id"] },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const frame = frameOf(project.id, args.frame_id);
      const html = frameToHtml(frame, { ids: true });
      const png = args.include_image === false ? null : await store.snapshot(project.id, frame.id);
      const data = { ...frameSummary(frame), notes: frame.notes, ...wiring(store, project.id, frame), html, render: png ? "attached" : "none of this version yet (the canvas renders frames while it is open)" };
      const extra: McpContent[] = png ? [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }] : [];
      return ok(`${frame.name} (${frame.id}), version ${frame.version}, ${countNodes(frame.root)} nodes.`, data, extra);
    }),
  });

  const frameFields = {
    name: { type: "string", description: "The frame's name (also its default screen id): \"Home\", \"Habit detail\"." },
    platform: platformArg,
    device: deviceArg,
    width: { type: "number", description: "Custom width in px (instead of a device)." },
    height: { type: "number", description: "Custom height in px." },
    screen_id: { type: "string", description: "The board screen it builds into (lower-case words joined by -). Default: from the name." },
    route: { type: "string", description: "Where it lives in the app: \"/habits/:id\"." },
    notes: { type: "string", description: "Notes for the builder about the whole screen: data, states, rules." },
    kind: { type: "string", enum: [...DESIGN_FRAME_KINDS], description: "screen (built), component (a reusable piece) or note (canvas only). Default screen." },
    start: { type: "boolean", description: "The first screen of its flow (Play starts here)." },
    app_id: { type: "string", description: "The project app it builds into (vibeboard.config.json apps key). Default: the app of its platform." },
    x: { type: "number", description: "Canvas position. Default: right of the rightmost frame." },
    y: { type: "number", description: "Canvas position." },
  };

  mcp.tool({
    name: "design_create_frame",
    title: "Create a design frame",
    description:
      "Draw a new frame (one screen) from HTML: one root element sized to the device with inline styles (design_guide has the rules). Without x and y it is placed right of the rightmost frame. Returns the frame's id, screen id and any notes about what the HTML lost (unknown icons, dropped links, ignored classes).",
    inputSchema: { type: "object", properties: { project: projectArg, html: { type: "string", description: "The frame's HTML." }, ...frameFields, task_id: taskArg }, required: ["name", "html"] },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const html = typeof args.html === "string" ? args.html : "";
      if (!html.trim()) throw new Error("html is required: the frame's HTML (design_guide has the rules).");
      const device = str(args.device);
      if (device && !designDevice(device)) throw new Error(`Unknown device "${device}": design_guide lists the presets.`);
      const { frame, warnings } = store.importHtml(
        project.id,
        {
          html,
          name: str(args.name),
          device: device ?? (num(args.width) && num(args.height) ? null : undefined),
          platform: str(args.platform) as DesignFrame["platform"] | undefined,
          width: num(args.width),
          height: num(args.height),
          screenId: str(args.screen_id),
          route: str(args.route),
          notes: typeof args.notes === "string" ? args.notes : undefined,
          kind: str(args.kind) as DesignFrame["kind"] | undefined,
          start: typeof args.start === "boolean" ? args.start : undefined,
          appId: str(args.app_id),
          x: num(args.x),
          y: num(args.y),
        },
        writer(args, mc, project),
      );
      const data = { ...frameSummary(frame), warnings };
      return ok(`Created ${frame.name} (${frame.id}, screen ${frame.screenId}) at ${frame.x},${frame.y}: ${countNodes(frame.root)} nodes.${warnings.length ? ` ${warnings.length} note(s) below.` : ""}`, data);
    }),
  });

  mcp.tool({
    name: "design_update_frame",
    title: "Update a design frame",
    description:
      "Change a frame: new html replaces its content (data-id attributes keep existing nodes), and any of name, device, size, platform, screen id, route, notes, start, kind, app and position. Changing the device resizes the frame unless width and height are given.",
    inputSchema: { type: "object", properties: { project: projectArg, frame_id: frameArg, html: { type: "string", description: "The frame's new HTML (one root element)." }, ...frameFields, task_id: taskArg }, required: ["frame_id"] },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const current = frameOf(project.id, args.frame_id);
      let warnings: string[] = [];
      const html = typeof args.html === "string" && args.html.trim() ? args.html : null;
      const parsed = html ? validated(() => parseFrameHtml(html, { resolveLink: (ref) => store.resolve(project.id, ref)?.id ?? null })) : null;
      if (parsed) warnings = parsed.warnings;
      const device = str(args.device);
      const preset = device ? designDevice(device) : null;
      if (device && !preset) throw new Error(`Unknown device "${device}": design_guide lists the presets.`);
      const frame = store.update(
        project.id,
        current.id,
        (d) => {
          if (parsed) d.root = { ...d.root, style: parsed.style, children: parsed.children };
          if (str(args.name)) d.name = str(args.name) as string;
          if (preset) {
            d.device = preset.id;
            d.platform = preset.platform;
            d.width = preset.width;
            d.height = preset.height;
          }
          if (num(args.width)) {
            d.width = num(args.width) as number;
            if (!preset) d.device = null;
          }
          if (num(args.height)) {
            d.height = num(args.height) as number;
            if (!preset) d.device = null;
          }
          if (str(args.platform)) d.platform = str(args.platform) as DesignFrame["platform"];
          if (str(args.screen_id)) d.screenId = str(args.screen_id) as string;
          if (args.route !== undefined) d.route = str(args.route) ?? null;
          if (typeof args.notes === "string") d.notes = args.notes;
          if (typeof args.start === "boolean") d.start = args.start;
          if (str(args.kind)) d.kind = str(args.kind) as DesignFrame["kind"];
          if (args.app_id !== undefined) d.appId = str(args.app_id) ?? null;
          if (num(args.x) !== undefined) d.x = num(args.x) as number;
          if (num(args.y) !== undefined) d.y = num(args.y) as number;
        },
        writer(args, mc, project),
      );
      return ok(`Updated ${frame.name} (${frame.id}) to version ${frame.version}: ${countNodes(frame.root)} nodes.`, { ...frameSummary(frame), warnings });
    }),
  });

  mcp.tool({
    name: "design_edit_nodes",
    title: "Edit nodes of a frame",
    description:
      "Small changes to a frame by node id (data-id in design_read_frame), applied in order and saved together (nothing is saved when one fails). Each edit: node_id and any of text, style (merged; \"\" removes a property; camelCase or kebab-case), name, html (replaces the node), insert_html with position (before, after, first, last), delete, link_to (a frame name, screen id or id, \"back\", or \"\" to remove) with link_transition, spec ({ role, action, data, notes }; null clears), component, hidden.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectArg,
        frame_id: frameArg,
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              node_id: { type: "string" },
              text: { type: "string" },
              style: { type: "object", additionalProperties: { type: ["string", "number", "null"] } },
              name: { type: "string" },
              html: { type: "string" },
              insert_html: { type: "string" },
              position: { type: "string", enum: [...POSITIONS] },
              delete: { type: "boolean" },
              link_to: { type: ["string", "null"] },
              link_transition: { type: "string", enum: [...DESIGN_TRANSITIONS] },
              spec: { type: ["object", "null"], properties: { role: { type: "string" }, action: { type: "string" }, data: { type: "string" }, notes: { type: "string" } } },
              component: { type: ["string", "null"] },
              hidden: { type: "boolean" },
            },
            required: ["node_id"],
          },
        },
        task_id: taskArg,
      },
      required: ["frame_id", "edits"],
    },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const current = frameOf(project.id, args.frame_id);
      if (!Array.isArray(args.edits) || !args.edits.length) throw new Error("edits must be a non-empty list.");
      if (args.edits.length > 500) throw new Error("At most 500 edits per call.");
      const results: { node: string; done: string }[] = [];
      const frame = store.update(
        project.id,
        current.id,
        (draft) => {
          for (const edit of args.edits as NodeEdit[]) {
            if (!edit || typeof edit !== "object") throw new Error("Each edit must be an object.");
            results.push({ node: String(edit.node_id), done: applyEdit(store, project.id, draft, edit) });
          }
          if (countNodes(draft.root) > MAX_NODES_PER_FRAME) throw new Error(`A frame holds at most ${MAX_NODES_PER_FRAME} nodes.`);
        },
        writer(args, mc, project),
      );
      return ok(`Edited ${frame.name} (${frame.id}): version ${frame.version}, ${countNodes(frame.root)} nodes.`, { frame: frame.id, version: frame.version, edits: results });
    }),
  });

  mcp.tool({
    name: "design_delete_frame",
    title: "Delete a design frame",
    description: "Delete a frame from the canvas (it is kept in the project's design trash).",
    inputSchema: { type: "object", properties: { project: projectArg, frame_id: frameArg, task_id: taskArg }, required: ["frame_id"] },
    annotations: { destructiveHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const frame = frameOf(project.id, args.frame_id);
      store.delete(project.id, frame.id);
      return ok(`Deleted ${frame.name} (${frame.id}).`, { deleted: frame.id });
    }),
  });

  mcp.tool({
    name: "design_build",
    title: "Build frames",
    description:
      "Start a build thread that implements frames in the real code, like the canvas's Build button: ui (screens with sample data) or full (screens, API, database and the wiring). It captures the built screens under the frames' screen ids. Returns the task.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectArg,
        frame_ids: { type: "array", items: { type: "string" }, description: "Frames to build (ids, names or screen ids)." },
        scope: { type: "string", enum: ["ui", "full"], description: "ui or full (default ui)." },
        notes: { type: "string", description: "Notes for the builder: stack choices, backend rules." },
      },
      required: ["frame_ids"],
    },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      if (!Array.isArray(args.frame_ids) || !args.frame_ids.length) throw new Error("frame_ids must list the frames to build.");
      const frameIds = args.frame_ids.map((ref) => frameOf(project.id, ref).id);
      const task = await launchBuildThread(ctx, store, project.id, { frameIds, scope: args.scope ?? "ui", notes: args.notes }, mc.author);
      return ok(`Started build task #${task.number} for ${frameIds.length} frame${frameIds.length === 1 ? "" : "s"}.`, { task: { id: task.id, number: task.number, title: task.title, state: task.state } });
    }),
  });

  mcp.resource({
    uri: "vibeboard://p/{project}/design",
    name: "design",
    title: "Design canvas",
    description: "A project's design canvas: every frame with its platform, device, size, screen id, route and last build.",
    mimeType: "application/json",
    async list() {
      return ctx.services.projects.list().map((p) => ({ uri: designUri(p.slug), name: `${p.name} design`, mimeType: "application/json" }));
    },
    async read(uri, params) {
      const project = ctx.services.projects.get(params.project);
      return [{ uri, mimeType: "application/json", text: JSON.stringify({ frames: store.list(project.id).map(frameSummary) }, null, 2) }];
    },
  });
}
