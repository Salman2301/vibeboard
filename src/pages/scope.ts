// A work page's scope: the screens it shows (its screens plus the screens of its flows), how a scope
// edit applies, and the explore board narrowed to it. Lanes and sections with nothing left drop out.
import { HttpError } from "../core/context.ts";
import type { Board, PageScope, PageScopeInput } from "../shared/types.ts";

const MAX_SCOPE = 500;
const MAX_REASON = 500;

/** The screens a scope shows: its screens, the screens its flows take, and the screens whose home lane is one of its flows. */
export function scopeScreens(
  scope: Pick<PageScope, "screens" | "flows">,
  screens: { id: string; flowId: string; aliases: string[] }[],
  flows: { id: string; screenIds: string[] }[],
): Set<string> {
  const aliasOf = new Map<string, string>();
  for (const s of screens) for (const a of s.aliases) aliasOf.set(a, s.id);
  const canonical = (id: string) => aliasOf.get(id) ?? id;
  const out = new Set(scope.screens.map(canonical));
  const scopeFlows = new Set(scope.flows);
  for (const f of flows) if (scopeFlows.has(f.id)) for (const id of f.screenIds) out.add(canonical(id));
  for (const s of screens) if (scopeFlows.has(s.flowId)) out.add(s.id);
  return out;
}

/** Validate a scope edit from the owner or an agent (unknown ids are refused with the list, so they can be fixed). */
export function checkScopeInput(input: unknown, known: { screens: Set<string>; flows: Set<string> }): PageScopeInput {
  const body = (input ?? {}) as Record<string, unknown>;
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "The scope must be an object {screens?, flows?, reason?, mode}.", "invalid_body");
  const mode = body.mode ?? "set";
  if (mode !== "set" && mode !== "add" && mode !== "remove") throw new HttpError(400, "mode must be set, add or remove.", "invalid_body");
  const list = (value: unknown, name: "screens" | "flows"): string[] | undefined => {
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v)) throw new HttpError(400, `${name} must be a list of ${name === "screens" ? "screen" : "flow"} ids.`, "invalid_body");
    const ids = [...new Set(value as string[])];
    if (ids.length > MAX_SCOPE) throw new HttpError(400, `A scope has at most ${MAX_SCOPE} ${name}.`, "invalid_body");
    // Removing an id that is gone from the board is fine; adding one is not.
    const unknown = mode === "remove" ? [] : ids.filter((id) => !known[name].has(id));
    if (unknown.length) throw new HttpError(400, `Unknown ${name === "screens" ? "screen" : "flow"} id(s): ${unknown.slice(0, 10).join(", ")}${unknown.length > 10 ? "…" : ""}.`, "invalid_body");
    return ids;
  };
  const reason = body.reason;
  if (reason !== undefined && reason !== null && typeof reason !== "string") throw new HttpError(400, "reason must be a string.", "invalid_body");
  return {
    mode,
    screens: list(body.screens, "screens"),
    flows: list(body.flows, "flows"),
    reason: reason === undefined ? undefined : reason === null ? null : reason.trim().slice(0, MAX_REASON) || null,
  };
}

/** The scope after an edit. `set` replaces only the lists it is given. */
export function applyScope(current: PageScope, input: PageScopeInput, by: NonNullable<PageScope["by"]>): PageScope {
  const merge = (now: string[], change: string[] | undefined): string[] => {
    if (!change) return now;
    if (input.mode === "set") return change;
    if (input.mode === "add") return [...new Set([...now, ...change])];
    const drop = new Set(change);
    return now.filter((id) => !drop.has(id));
  };
  return {
    screens: merge(current.screens, input.screens),
    flows: merge(current.flows, input.flows),
    reason: input.reason === undefined ? current.reason : input.reason,
    by,
  };
}

/**
 * The board narrowed to `keep` (canonical screen ids): screens, lanes (a lane of `flows` stays even when
 * none of its screens is kept), sections with nothing left and arrows that leave the scope drop out.
 */
export function narrowBoard(board: Board, keep: Set<string>, flows: Set<string> = new Set()): Board {
  const sections = board.sections
    .map((section) => ({
      ...section,
      lanes: section.lanes
        .map((lane) => ({ ...lane, screenIds: lane.screenIds.filter((id) => keep.has(id)) }))
        .filter((lane) => lane.screenIds.length > 0 || flows.has(lane.flow.id)),
    }))
    .filter((section) => section.lanes.length > 0);
  return {
    ...board,
    sections,
    screens: board.screens.filter((s) => keep.has(s.id)),
    edges: board.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
  };
}

/** The board without some apps' sections (explore pages hide apps moved to their own work page). */
export function hideApps(board: Board, apps: string[]): Board {
  if (!apps.length) return board;
  const hidden = new Set(apps);
  const keep = new Set(board.screens.filter((s) => !hidden.has(s.app)).map((s) => s.id));
  return {
    ...board,
    sections: board.sections.filter((s) => !hidden.has(s.app.id)),
    screens: board.screens.filter((s) => keep.has(s.id)),
    edges: board.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
  };
}
