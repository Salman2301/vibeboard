// A work page's scope as the scope editor edits it: whole flows (lanes) plus single screens, over the
// structure of the base explore board. Pure, so it is unit-tested (test/unit/web/work-scope.test.ts).
import type { Board, BoardLane, BoardSection, Comment, PageScope, Task } from "../../../src/shared/types.ts";

/** The editor's selection: a flow id keeps every screen of its lane, now and later. */
export interface ScopeDraft {
  flows: ReadonlySet<string>;
  screens: ReadonlySet<string>;
}

type Structure = Pick<Board, "sections">;

export function draftOf(scope: Pick<PageScope, "screens" | "flows">): ScopeDraft {
  return { flows: new Set(scope.flows), screens: new Set(scope.screens) };
}

function lanes(board: Structure): BoardLane[] {
  return board.sections.flatMap((s) => s.lanes);
}

/** What a whole flow brings in, as the server counts it: the screens it takes plus the screens drawn in its lane. */
function flowScreens(lane: BoardLane): string[] {
  return [...new Set([...lane.flow.screenIds, ...lane.screenIds])];
}

/** The screens a draft shows on the board: its screens plus the screens of its flows. */
export function scopedScreens(board: Structure, draft: ScopeDraft): Set<string> {
  const out = new Set(draft.screens);
  for (const l of lanes(board)) if (draft.flows.has(l.flow.id)) for (const id of flowScreens(l)) out.add(id);
  return out;
}

export function laneState(draft: ScopeDraft, lane: BoardLane): boolean | "mixed" {
  if (draft.flows.has(lane.flow.id)) return true;
  const n = lane.screenIds.filter((id) => draft.screens.has(id)).length;
  return n === 0 ? false : n === lane.screenIds.length ? true : "mixed";
}

export function sectionState(draft: ScopeDraft, section: BoardSection, loose: string[] = []): boolean | "mixed" {
  const states = [...section.lanes.map((l) => laneState(draft, l)), ...loose.map((id) => draft.screens.has(id))];
  if (states.length === 0) return false;
  if (states.every((s) => s === true)) return true;
  return states.some((s) => s !== false) ? "mixed" : false;
}

/** Whole lane on (the flow, so later screens of it come along) or off (the flow and its screens). */
export function toggleLane(draft: ScopeDraft, lane: BoardLane, on: boolean): ScopeDraft {
  const flows = new Set(draft.flows);
  const screens = new Set(draft.screens);
  if (on) flows.add(lane.flow.id);
  else flows.delete(lane.flow.id);
  for (const id of lane.screenIds) screens.delete(id);
  return { flows, screens };
}

/**
 * One screen on or off. Off on a screen that a whole flow brings in turns that flow into its other
 * screens, so only this one drops out.
 */
export function toggleScreen(board: Structure, draft: ScopeDraft, screenId: string, on: boolean): ScopeDraft {
  const flows = new Set(draft.flows);
  const screens = new Set(draft.screens);
  if (on) {
    if (!scopedScreens(board, draft).has(screenId)) screens.add(screenId);
    return { flows, screens };
  }
  screens.delete(screenId);
  for (const l of lanes(board)) {
    const brought = flowScreens(l);
    if (!flows.has(l.flow.id) || !brought.includes(screenId)) continue;
    flows.delete(l.flow.id);
    for (const id of brought) if (id !== screenId) screens.add(id);
  }
  return { flows, screens };
}

/** Every lane of a section (and its screens in no lane) on or off. */
export function toggleSection(draft: ScopeDraft, section: BoardSection, on: boolean, loose: string[] = []): ScopeDraft {
  let next = draft;
  for (const l of section.lanes) next = toggleLane(next, l, on);
  const screens = new Set(next.screens);
  for (const id of loose) {
    if (on) screens.add(id);
    else screens.delete(id);
  }
  return { flows: next.flows, screens };
}

/** Screens of a section that are in none of its lanes (drawn in the board's last row). */
export function looseScreens(board: Pick<Board, "sections" | "screens">, section: BoardSection): string[] {
  const inLane = new Set(section.lanes.flatMap((l) => l.screenIds));
  return board.screens.filter((s) => s.app === section.app.id && !inLane.has(s.id)).map((s) => s.id);
}

export function sameDraft(a: ScopeDraft, b: ScopeDraft): boolean {
  const eq = (x: ReadonlySet<string>, y: ReadonlySet<string>) => x.size === y.size && [...x].every((v) => y.has(v));
  return eq(a.flows, b.flows) && eq(a.screens, b.screens);
}

// ---------------------------------------------------------------- suggestions

export interface Suggestion {
  screenId: string;
  /** Why it is suggested ("Commented", "Captured in Try 2"…). */
  why: string;
}

/**
 * Screens the change likely touches, from what the client already has: the page's tasks (their
 * context, the comments they answer, the screens their tries captured or missed) and the screens the
 * main checkout's branch makes stale when the page is on that branch. In board order.
 */
export function suggestScreens(board: Pick<Board, "sections" | "screens">, tasks: Task[], comments: Comment[], affected: string[] = []): Suggestion[] {
  const known = new Map(board.screens.map((s, i) => [s.id, i]));
  const alias = new Map(board.screens.flatMap((s) => s.aliases.map((a) => [a, s.id] as const)));
  const why = new Map<string, string>();
  const add = (id: string | null | undefined, reason: string) => {
    const sid = id ? (known.has(id) ? id : alias.get(id)) : undefined;
    if (sid && !why.has(sid)) why.set(sid, reason);
  };
  const byId = new Map(comments.map((c) => [c.id, c]));
  const laneOf = new Map(lanes(board).map((l) => [l.flow.id, flowScreens(l)]));
  for (const t of tasks) {
    for (const id of t.commentIds) add(byId.get(id)?.screenId, `Commented (#${byId.get(id)?.number ?? "?"})`);
    for (const c of t.context) {
      if (c.kind === "screen") add(c.id, `Context of task #${t.number}`);
      else if (c.kind === "flow") for (const id of laneOf.get(c.id) ?? []) add(id, `Flow in task #${t.number}'s context`);
      else if (c.kind === "comment") add(byId.get(c.id)?.screenId, `Context of task #${t.number}`);
    }
    for (const s of board.screens) {
      const c = s.candidates.find((x) => x.taskId === t.id);
      if (c) add(s.id, `Captured in Try ${c.iteration}`);
      else if (s.current?.taskId === t.id) add(s.id, `Applied from task #${t.number}`);
    }
    for (const it of t.iterations) {
      for (const r of it.regressions) add(r.screenId, `Regression in Try ${it.n}`);
      for (const m of it.missing) add(m.screenId, `Expected in Try ${it.n}`);
    }
  }
  for (const id of affected) add(id, "Made stale by the branch's changes");
  return [...why.entries()].map(([screenId, w]) => ({ screenId, why: w })).sort((a, b) => (known.get(a.screenId) ?? 0) - (known.get(b.screenId) ?? 0));
}
