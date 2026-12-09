// A screen's way in (docs/plans/screen-flows-and-store.md, "Screens and their flows" 2 and 4): the steps of the
// flow that owns it, up to and including its screenshot, and the steps that land on another screen of the board
// (a screenshot taken on the way, a goto whose path is a screen's route), which the list links to.
// Pure (no DOM, no React), so the unit tests run it under node.
import { screenAtPath, stepsTo, urlPath, type ScreenRoute } from "../../../src/shared/flowsteps.ts";
import type { Flow, FlowStep, FlowStepKind, Screen } from "../../../src/shared/types.ts";

// The matching itself is shared with the server, which draws the board's arrows from the same links.
export { routeScore, screenAtPath, stepsTo, urlPath, type ScreenRoute } from "../../../src/shared/flowsteps.ts";

/** What a screen needs for its steps to be matched: its id, its earlier ids, and the app its flow belongs to. */
export type ScreenKey = Pick<Screen, "id" | "aliases" | "app">;

/** One step of the list, numbered from 1. */
export interface WayStep {
  n: number;
  step: FlowStep;
  /** The screen's own screenshot: the step the list leads to. */
  target: boolean;
  /** Another screen of the board the step lands on (a pass-through shot, a goto to its route); null otherwise. */
  link: string | null;
}

export interface WayIn {
  steps: WayStep[];
  /** The flow shoots the screen: false when none of its shot steps names it (then every step is listed). */
  found: boolean;
  /** Steps the flow takes after the screen's shot (a journey flow goes on to other screens). */
  after: number;
}

/** The board screen a shot step names (by id or alias), or null when it is not on the board. */
function screenNamed(id: string, screens: readonly ScreenRoute[]): string | null {
  const s = screens.find((x) => !x.removedAt && (x.id === id || x.aliases.includes(id)));
  return s?.id ?? null;
}

/**
 * The screen's way in through its flow: the steps up to its shot, numbered, with the screen's shot marked as the
 * target and the steps that land on another board screen linked to it. A goto to the screen's own route is not a
 * link (the list is already about that screen).
 */
export function wayIn(flow: Pick<Flow, "steps" | "screenIds">, screen: ScreenKey, screens: readonly ScreenRoute[]): WayIn {
  const ids = [screen.id, ...screen.aliases];
  const cut = stepsTo(flow.steps ?? [], ids);
  const prefer = new Set(flow.screenIds);
  const steps = cut.steps.map((step, i): WayStep => {
    const target = i === cut.target;
    let link: string | null = null;
    if (step.kind === "shot" && step.screenId && !target) link = screenNamed(step.screenId, screens);
    else if (step.kind === "goto" && step.url) {
      const path = urlPath(step.url);
      if (path !== null) link = screenAtPath(path, screens, { app: screen.app, prefer });
    }
    return { n: i + 1, step, target, link: link === screen.id ? null : link };
  });
  return { steps, found: cut.target >= 0, after: cut.after };
}

/** The icon of a step kind (names of the board's icon set). */
export const STEP_ICON = {
  launch: "play",
  "sign-in": "user",
  goto: "globe",
  tap: "arrow-tool",
  input: "keyboard",
  assert: "check",
  scroll: "chevrons-up-down",
  wait: "clock",
  subflow: "layers",
  shot: "image",
  other: "dot",
} as const satisfies Record<FlowStepKind, string>;

/** "Duplicate of Settings": the flow that owns the screen this one also targets (its name, else its file's). */
export function duplicateName(id: string, flows: ReadonlyMap<string, Pick<Flow, "name">>): string {
  return flows.get(id)?.name ?? id.split("/").pop() ?? id;
}

/**
 * The duplicate-target badge of the flow that owns `screen`, or null when the flow is no duplicate. A duplicate owns
 * nothing of its target (the flow registered first does), but it still owns the screens it passes that no flow
 * targets: shown on one of those, the badge speaks of the flow's target, not of the screen. `titleOf` names a screen.
 */
export function duplicateNote(
  flow: Pick<Flow, "duplicateOf" | "targetScreen">,
  screen: ScreenKey,
  flows: ReadonlyMap<string, Pick<Flow, "name">>,
  titleOf: (screenId: string) => string,
): { label: string; title: string } | null {
  if (!flow.duplicateOf) return null;
  const other = duplicateName(flow.duplicateOf, flows);
  if (!flow.targetScreen || [screen.id, ...screen.aliases].includes(flow.targetScreen)) {
    return { label: `Duplicate of ${other}`, title: "Another flow targets this screen too and was registered first: it owns the screen's versions." };
  }
  const target = titleOf(flow.targetScreen);
  return {
    label: `${target} belongs to ${other}`,
    title: `This flow is made for ${target}, which ${other} targets too and was registered first: ${other} owns ${target}'s versions. This screen stays with this flow.`,
  };
}
