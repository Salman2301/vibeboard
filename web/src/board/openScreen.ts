// Opening a screen to test it (§9), the pure part: which flows can take you to a screen, who they sign
// in as, the URL to open it at in your own browser, and what an open session's card says.
// Pure (no DOM, no React), so the unit tests run it under node.
import type { BoardScreen, DevServer, Flow, Platform, Run, Shot, ShotRef } from "../../../src/shared/types.ts";

/**
 * The flows that reach a screen, the one whose lane it is drawn in first. A proposed flow only exists in
 * its task's worktree, so it can only open a work page's "after".
 */
export function flowsReaching(flows: Iterable<Flow>, screen: Pick<BoardScreen, "id" | "aliases" | "flowId">, side: "before" | "after" | null): Flow[] {
  const ids = new Set([screen.id, ...screen.aliases]);
  return [...flows]
    .filter((f) => !f.removedAt && (!f.proposedBy || side === "after") && f.screenIds.some((id) => ids.has(id)))
    .sort((a, b) => Number(b.id === screen.flowId) - Number(a.id === screen.flowId) || a.order - b.order);
}

/** "signed in as Admin, Member" (role titles from the setup, else the ids) or "signed out". */
export function signedInAs(flow: Pick<Flow, "roles">, roles: readonly { id: string; title: string }[] = []): string {
  if (!flow.roles.length) return "signed out";
  return `signed in as ${flow.roles.map((id) => roles.find((r) => r.id === id)?.title || id).join(", ")}`;
}

/**
 * Where a screen is in the app: `open`, a path to open in a browser (the path the shot was taken at, else
 * the screen's route when it has no parameters), and `copy`, the route to copy (the taken path first).
 */
export function screenPaths(screen: Pick<BoardScreen, "route" | "current" | "before">, shot: ShotRef | null): { open: string | null; copy: string | null } {
  const full: Shot | null = shot ? ([screen.current, screen.before].find((s) => s?.id === shot.id) ?? ("urlPath" in shot ? (shot as Shot) : null)) : null;
  const taken = full?.urlPath ?? null;
  const route = screen.route;
  const openable = route && route.startsWith("/") && !/[:*[]/.test(route) ? route : null;
  return { open: taken ?? openable, copy: taken ?? route };
}

/**
 * The web dev server to open a path on: the app's service (`service`, when known) running for the card's
 * checkout, else any running one of the project, else the last one used (it may be stopped).
 */
export function devServerFor(servers: readonly DevServer[], projectId: string, checkout: string | null, service: string | null): DevServer | null {
  const all = servers.filter((d) => d.projectId === projectId && d.name !== "metro" && d.url);
  const named = service ? all.filter((d) => d.name === service) : all;
  const pool = named.length ? named : all;
  const up = pool.filter((d) => d.state === "up");
  const recent = [...pool].sort((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""));
  return up.find((d) => d.checkout === checkout) ?? up[0] ?? recent[0] ?? null;
}

/** A path on a dev server: the URL, what the menu shows of it, and whether the server is up. */
export function urlOn(server: Pick<DevServer, "url" | "state">, path: string): { href: string; label: string; live: boolean } | null {
  try {
    const u = new URL(path, server.url);
    return { href: u.href, label: `${u.host}${u.pathname}`, live: server.state === "up" };
  } catch {
    return null;
  }
}

/** What a platform's table is called in copy: a test browser, an iOS simulator or an Android emulator. */
export function tableWord(platform: Platform): "test browser" | "simulator" | "emulator" {
  return platform === "web" ? "test browser" : platform === "android" ? "emulator" : "simulator";
}

/** What an open session's card says about its run. `device`: the simulator's or emulator's name (null for web). */
export function sessionStatus(
  run: Pick<Run, "status" | "interactive" | "progress"> | null,
  o: { title: string; platform: Platform; device: string | null; busy?: "done" | "restart" | null; heldBy?: string[] },
): { headline: string; ready: boolean; progress: number | null; stoppedAt: string | null } {
  const table = tableWord(o.platform);
  const ready = !!run && run.status === "running" && run.interactive;
  const p = run?.progress;
  const steps = p?.stepCount ? `step ${Math.min(p.stepIndex, p.stepCount)}/${p.stepCount}` : p?.stepIndex ? `step ${p.stepIndex}` : null;
  let headline: string;
  if (o.busy === "restart") headline = `Restarting ${o.title}`;
  else if (o.busy === "done") headline = `Ending ${o.title}`;
  else if (!run || run.status === "queued") headline = `Waiting for a ${table} for ${o.title}${o.heldBy?.length ? `: in use by ${o.heldBy.join(" and ")}` : ""}`;
  else if (run.status === "leasing") headline = `Getting a ${table} for ${o.title}`;
  else if (run.status === "preparing") headline = `Starting the dev servers for ${o.title}`;
  else if (ready) headline = `Ready: test it in the ${o.platform === "web" ? "browser" : table}`;
  else headline = `Opening ${o.title} ${o.device ? `on ${o.device}` : `in the ${table}`}${steps ? ` · ${steps}` : ""}`;
  return {
    headline,
    ready,
    progress: !ready && run?.status === "running" && p?.stepCount ? Math.min(1, p.stepIndex / p.stepCount) : null,
    // The runner says where it stopped when that is not the screen itself ("stopped after <subflow>").
    stoppedAt: ready && p?.step && !/^ready\b/i.test(p.step) ? p.step : null,
  };
}
