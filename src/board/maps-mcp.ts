// MCP surface of element maps: `screen_text`, a screen's aria snapshot and element summary for a few
// hundred tokens instead of the image.
import { HttpError } from "../core/context.ts";
import type { Ctx, McpRegistry, McpToolResult } from "../core/context.ts";
import { parsePageRef } from "../pages/ref.ts";
import { deviceIdsOf } from "../shared/devices.ts";
import type { ElementMap, Id, MapElement, ScreenDetail, Shot } from "../shared/types.ts";
import { actionable, type MapStore } from "./maps.ts";
import { resolveVariant, variantLabel } from "./roles.ts";

/** Enough to act on a screen; the full map stays a GET away. */
const MAX_LISTED = 120;
const MAX_ARIA_CHARS = 6000;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function registerMapsMcp(ctx: Ctx, mcp: McpRegistry, maps: MapStore): void {
  /** A page by id, `<kind>:<slug>`, or a bare slug (explore pages first). */
  const pageId = (projectId: Id, page: string): Id => {
    const pages = ctx.services.pages;
    if (!pages) throw new Error("Pages are not available in this daemon.");
    const ref = parsePageRef(page);
    if (typeof ref !== "string") return pages.get(projectId, ref).id;
    for (const candidate of [ref, { kind: "explore" as const, slug: ref }, { kind: "work" as const, slug: ref }]) {
      try {
        return pages.get(projectId, candidate).id;
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
      }
    }
    throw new Error(`No page "${page}" (list_boards shows them).`);
  };

  mcp.tool({
    name: "screen_text",
    title: "Read a screen as text",
    description:
      "A screen as text, for a few hundred tokens instead of the image: the aria snapshot of its current shot and its interactive elements and headings, " +
      "each with a selector (getByTestId / getByRole / CSS), its React components and approximate source file. With `device`, that device's shot (each device lays the " +
      "screen out on its own); with `page`, that board's shot (an environment's or a work page's). Web screens only: mobile shots have no element map; use get_screen for the image.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project slug or id. Default: the project of the current directory." },
        screen: { type: "string", description: "Screen id (or an old id it was renamed from)." },
        device: { type: "string", description: "A device of the screen's app (desktop, tablet, mobile or a custom one). Default: the app's first device." },
        page: { type: "string", description: 'Board: an environment ("staging") or work page ("pr-2035"), as "explore:<slug>", "work:<slug>" or its id. Default: the base board.' },
      },
      required: ["screen"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    async handler(args, mc): Promise<McpToolResult> {
      try {
        const project = mc.project(args.project);
        const screenId = str(args.screen);
        if (!screenId) throw new Error("screen is required");
        const page = str(args.page);
        const screen = await ctx.services.board.screen(project.id, screenId, page ? { pageId: pageId(project.id, page) } : {});
        const app = lastGoodApp(ctx, project.id, screen.app);
        const asked = str(args.device);
        // A role variant reads as "desktop@member" (the screen as member on desktop).
        const stored = asked ? resolveVariant(app, asked) : "";
        if (stored === null) throw new Error(`No device "${asked}" on ${screen.app}${app ? `: it captures ${deviceIdsOf(app).join(", ") || "one device"}` : ""}.`);
        const device = variantLabel(stored, app);
        const shot = stored ? (screen.devices?.[stored]?.current ?? null) : screen.current;
        if (!shot) return text(`${screen.title} (${screen.id}) was never captured${device ? ` on ${device}` : ""}${page ? ` on ${page}` : ""}.`);
        const map = shot.mapHash ? await maps.read(project.id, shot.mapHash) : null;
        if (!map) {
          return text(
            `${screen.title} (${screen.id}) has no element map: ${shot.mapHash ? "its file is missing" : "a mobile screen, or a web shot taken without the shot runtime (an older shot() helper)"}. Use get_screen for the image.`,
          );
        }
        return {
          content: [{ type: "text", text: screenText(screen, shot, map, device) }],
          structuredContent: { screen: screen.id, device: device ?? undefined, shotId: shot.id, mapHash: shot.mapHash, url: map.url },
        };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
    },
  });
}

/** The screen's app as the last valid config has it (null when the config cannot be read). */
function lastGoodApp(ctx: Ctx, projectId: Id, appId: string) {
  try {
    return ctx.services.projects.config(projectId).apps[appId] ?? null;
  } catch {
    return null;
  }
}

function text(value: string): McpToolResult {
  return { content: [{ type: "text", text: value }] };
}

/** One line per element: what it is, how to select it, which components render it and where. */
function elementLine(el: MapElement): string {
  const label = el.name ?? el.text;
  const what = `${el.role ?? el.tag}${label ? ` ${JSON.stringify(label)}` : ""}`;
  const parts = [what, el.selector];
  if (el.component.length) parts.push(el.component.slice(0, 3).join(" < "));
  if (el.source) parts.push(el.source);
  return `- ${parts.join(" · ")}`;
}

/** The token-cheap view of a screen: its elements to act on, its links and the aria snapshot. */
export function screenText(screen: Pick<ScreenDetail, "id" | "title">, shot: Pick<Shot, "id" | "version">, map: ElementMap, device: string | null = null): string {
  const listed = map.elements.filter((el) => actionable(el) || el.testId !== null);
  const lines = [
    `${screen.title} (${screen.id})${device ? ` on ${device}` : ""} · ${map.url}${shot.version ? ` · v${shot.version}` : ""} · shot ${shot.id} · viewport ${map.viewport.w}×${map.viewport.h}`,
    map.title ? `Title: ${map.title}` : null,
    map.cut ? `Cut at ${map.page.h} px of a ${map.cut} px page (the full-page cap).` : null,
    map.hidden?.count ? `Hidden for the capture: ${map.hidden.count} element${map.hidden.count === 1 ? "" : "s"} (${map.hidden.selectors.slice(0, 8).join(", ")}).` : null,
    "",
    `Elements to act on (${listed.length}; selector · components, innermost first · approximate source):`,
    ...listed.slice(0, MAX_LISTED).map(elementLine),
    listed.length > MAX_LISTED ? `- … ${listed.length - MAX_LISTED} more` : null,
  ];
  const scrollers = (map.scrollers ?? []).slice(0, 20);
  if (scrollers.length) {
    lines.push("", "Scrolls inside (more than the shot shows):");
    for (const sc of scrollers) lines.push(`- ${sc.selector}${sc.down ? ` · ↓ ${sc.down} px more` : ""}${sc.right ? ` · → ${sc.right} px more` : ""}`);
  }
  if (map.links.length) lines.push("", `Links: ${map.links.slice(0, 40).join(", ")}${map.links.length > 40 ? `, … ${map.links.length - 40} more` : ""}`);
  if (map.aria) {
    const aria = map.aria.length > MAX_ARIA_CHARS ? `${map.aria.slice(0, MAX_ARIA_CHARS)}\n… (${map.aria.length - MAX_ARIA_CHARS} more characters)` : map.aria;
    lines.push("", "Aria snapshot:", aria);
  }
  return lines.filter((line) => line !== null).join("\n");
}
