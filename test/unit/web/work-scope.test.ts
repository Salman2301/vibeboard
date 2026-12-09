// The scope editor's selection (web/src/work/scope.ts): whole flows and single screens over the base
// board's lanes, what ticking a lane, a section or one screen does, and the suggested screens.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Board, BoardLane, BoardScreen, BoardSection, Comment, Task } from "../../../src/shared/types.ts";
import { draftOf, laneState, looseScreens, sameDraft, scopedScreens, sectionState, suggestScreens, toggleLane, toggleScreen, toggleSection } from "../../../web/src/work/scope.ts";

function lane(id: string, screenIds: string[], takes: string[] = screenIds): BoardLane {
  return { flow: { id, name: id, screenIds: takes } as BoardLane["flow"], screenIds };
}

function screen(id: string, app: string, more: Partial<BoardScreen> = {}): BoardScreen {
  return { id, app, title: id, aliases: [], candidates: [], current: null, ...more } as unknown as BoardScreen;
}

const auth = lane("auth", ["login", "home"]);
// Settings passes through home (drawn in the auth lane) before its own screens.
const settings = lane("settings", ["settings", "billing"], ["home", "settings", "billing"]);
const web: BoardSection = { app: { id: "web", title: "Web", platform: "web", runner: "playwright" }, lanes: [auth, settings] };
const board: Pick<Board, "sections" | "screens"> = {
  sections: [web],
  screens: [screen("login", "web", { aliases: ["signin"] }), screen("home", "web"), screen("settings", "web"), screen("billing", "web"), screen("orphan", "web")],
};

const empty = () => draftOf({ screens: [], flows: [] });
const sorted = (s: Set<string>) => [...s].sort();

test("a draft shows its screens plus every screen its flows take", () => {
  assert.deepEqual(sorted(scopedScreens(board, draftOf({ screens: ["orphan"], flows: ["settings"] }))), ["billing", "home", "orphan", "settings"]);
  assert.deepEqual(sorted(scopedScreens(board, empty())), []);
});

test("ticking a lane takes the whole flow and drops its single screens; unticking drops both", () => {
  const picked = toggleLane(draftOf({ screens: ["login"], flows: [] }), auth, true);
  assert.deepEqual([...picked.flows], ["auth"]);
  assert.deepEqual([...picked.screens], []);
  assert.equal(laneState(picked, auth), true);
  const off = toggleLane(picked, auth, false);
  assert.ok(sameDraft(off, empty()));
});

test("a lane with some of its screens is mixed", () => {
  const d = toggleScreen(board, empty(), "login", true);
  assert.equal(laneState(d, auth), "mixed");
  assert.equal(laneState(d, settings), false);
  assert.equal(sectionState(d, web, looseScreens(board, web)), "mixed");
});

test("unticking one screen of a whole flow keeps the flow's other screens, as single screens", () => {
  const d = toggleScreen(board, draftOf({ screens: [], flows: ["settings"] }), "settings", false);
  assert.deepEqual([...d.flows], []);
  assert.deepEqual(sorted(new Set(d.screens)), ["billing", "home"]);
  assert.deepEqual(sorted(scopedScreens(board, d)), ["billing", "home"]);
});

test("ticking a screen a flow already brings in adds nothing", () => {
  const d = toggleScreen(board, draftOf({ screens: [], flows: ["settings"] }), "home", true);
  assert.deepEqual([...d.screens], []);
});

test("a section toggles its lanes and the screens in no lane", () => {
  const loose = looseScreens(board, web);
  assert.deepEqual(loose, ["orphan"]);
  const all = toggleSection(empty(), web, true, loose);
  assert.deepEqual(sorted(new Set(all.flows)), ["auth", "settings"]);
  assert.deepEqual([...all.screens], ["orphan"]);
  assert.equal(sectionState(all, web, loose), true);
  assert.ok(sameDraft(toggleSection(all, web, false, loose), empty()));
});

test("suggestions come from the page's tasks and comments, in board order, each with one reason", () => {
  const task = {
    id: "t1",
    number: 7,
    commentIds: ["c1"],
    context: [{ kind: "flow", id: "settings" }],
    iterations: [{ n: 1, regressions: [{ screenId: "orphan", reason: "x" }], missing: [] }],
  } as unknown as Task;
  const comments = [{ id: "c1", number: 3, screenId: "signin" }] as unknown as Comment[];
  const got = suggestScreens(board, [task], comments, ["login"]);
  assert.deepEqual(
    got.map((s) => s.screenId),
    ["login", "home", "settings", "billing", "orphan"],
  );
  // The comment's old screen id resolves to the screen; the first reason found is kept.
  assert.equal(got[0].why, "Commented (#3)");
  assert.equal(got.find((s) => s.screenId === "orphan")?.why, "Regression in Try 1");
});
