// Role variants in a run (docs/plans/screen-flows-and-store.md, decisions 9-10). A flow that signs in as exactly
// one role (its base) can run as another role R without an edit: R's email and password go under the base's
// <BASE>_EMAIL / <BASE>_PASSWORD names, with VIBEBOARD_ROLE=R. A run is a series of passes:
//   main     the flows as their screens' primary role, on every capture device (these feed flow health)
//   variant  each other ticked role, on the primary device only (never health; a failure can be "no access")
import { readFileSync } from "node:fs";
import type { FlowRolePlan } from "../shared/types.ts";
import { accountEnvNames } from "./accounts.ts";
import type { FlowJob, FlowOutcome } from "./flowrun.ts";

/** The env var a flow reads to know who it signs in as (the signIn() helper caches per this role). */
export const ROLE_ENV = "VIBEBOARD_ROLE";
/** Where signIn() keeps each role's signed-in storage state for the rest of the run. */
export const AUTH_DIR_ENV = "VIBEBOARD_AUTH_DIR";

export interface RolePass {
  /** main: the flows' primary runs (they count for health) · variant: another ticked role on the primary device. */
  kind: "main" | "variant";
  /** The flows' own role whose env names carry `role`'s credentials; null = the flows as written. */
  base: string | null;
  /** The role signed in as; null = each flow's own (the default pass). */
  role: string | null;
  flowIds: string[];
}

/**
 * The passes of a run, in order: the default pass (flows without variants, or whose primary is their base), the
 * flows whose primary is another role grouped by (base, primary), then one variant pass per (base, role).
 * `canSignIn(role)`: the role has an email and a password saved. A primary without them runs as the base instead;
 * a variant without them is left out. Each such decision is a note for the run log.
 */
export function rolePasses(flowIds: string[], plans: Map<string, FlowRolePlan>, canSignIn: (role: string) => boolean): { passes: RolePass[]; notes: string[] } {
  const notes: string[] = [];
  const main: RolePass = { kind: "main", base: null, role: null, flowIds: [] };
  const grouped = new Map<string, RolePass>();
  const group = (kind: RolePass["kind"], base: string, role: string, flowId: string) => {
    const key = `${kind}\n${base}\n${role}`;
    const pass = grouped.get(key) ?? { kind, base, role, flowIds: [] };
    grouped.set(key, pass);
    pass.flowIds.push(flowId);
  };
  // The role each flow's main pass runs as: its primary, or its base when the primary has no sign-in saved.
  const ranAs = new Map<string, string>();
  for (const flowId of flowIds) {
    const plan = plans.get(flowId);
    if (plan) ranAs.set(flowId, plan.primary === plan.base || canSignIn(plan.primary) ? plan.primary : plan.base);
    if (!plan || plan.primary === plan.base) main.flowIds.push(flowId);
    else if (ranAs.get(flowId) === plan.primary) group("main", plan.base, plan.primary, flowId);
    else {
      notes.push(`flow ${flowId}: no sign-in saved for its primary role ${plan.primary}: it runs as ${plan.base}`);
      main.flowIds.push(flowId);
    }
  }
  for (const flowId of flowIds) {
    const plan = plans.get(flowId);
    for (const role of plan?.others ?? []) {
      if (!plan || role === ranAs.get(flowId)) continue;
      if (role === plan.base || canSignIn(role)) group("variant", plan.base, role, flowId);
      else notes.push(`flow ${flowId}: no sign-in saved for ${role}: its ${role} variant is not captured`);
    }
  }
  const all = [main, ...grouped.values()].filter((p) => p.flowIds.length);
  // Primary runs first: the no-access rule of a variant reads whether its flow's primary run passed.
  return { passes: [...all.filter((p) => p.kind === "main"), ...all.filter((p) => p.kind === "variant")], notes };
}

/** True when the env has the role's email and password (its <ROLE>_EMAIL / <ROLE>_PASSWORD). */
export function envCanSignIn(env: Record<string, string>, role: string): boolean {
  const names = accountEnvNames(role);
  return !!env[names.email] && !!env[names.password];
}

/**
 * The env of a pass: as `role`, `role`'s credentials under the `base` role's names (the flow reads only those), and
 * VIBEBOARD_ROLE naming the role signed in as, which signIn() keeps that session under. Every other pass runs its
 * flows as written: VIBEBOARD_ROLE is empty there, so signIn() keeps each session under the role it is called with
 * (a set one would file a flow whose role was not detected, or a flow of several roles, under another role's name).
 */
export function passEnv(env: Record<string, string>, pass: RolePass): Record<string, string> {
  if (!pass.base || !pass.role || pass.role === pass.base) return { ...env, [ROLE_ENV]: "" };
  const from = accountEnvNames(pass.role);
  const to = accountEnvNames(pass.base);
  return { ...env, [to.email]: env[from.email] ?? "", [to.password]: env[from.password] ?? "", [ROLE_ENV]: pass.role };
}

/** What a variant run came to: its shots, no access (a comparable "no access" shot), or broken (logged, no shot). */
export type VariantResult = "ok" | "no-access" | "broken" | "not-run";

/**
 * Decide a failed variant run (decision 10). It is "no access" when the flow's expectAccess() fired (the outcome's
 * access, from the "vibeboard-access" annotation), or, for a flow that never calls expectAccess, when its primary
 * run passed in this capture and the failure left a screenshot. Then the failure screenshot becomes the target
 * screen's shot with access "none" and the outcome counts as passed. A flow that calls expectAccess but failed
 * before it is broken.
 */
export function settleVariant(outcome: FlowOutcome, input: { target: string | null; callsExpectAccess: boolean; primaryPassed: boolean; device: string }): VariantResult {
  if (outcome.status === "passed") return "ok";
  if (outcome.status !== "failed") return "not-run";
  const image = outcome.failure?.imagePath ?? null;
  const fired = outcome.access === "none";
  const guessed = !input.callsExpectAccess && input.primaryPassed && !!image;
  // A flow that took its target screen and failed after it reached the screen: that is no access question.
  const tookTarget = !!input.target && outcome.files.some((f) => f.name === input.target);
  if (!(fired || guessed) || tookTarget) return "broken";
  outcome.access = "none";
  outcome.status = "passed";
  if (image && input.target) outcome.files.push({ name: input.target, path: image, device: input.device, access: "none" });
  return "no-access";
}

/** Whether a flow file calls the expectAccess() helper (read as text; an unreadable file does not). */
export function callsExpectAccess(file: string): boolean {
  try {
    return /\bexpectAccess\s*\(/.test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/** The shot a variant's "no access" picture stands for: the last asked screen of a scoped capture, else the flow's target (its last). */
export function targetShot(job: FlowJob, stopAfter: string[] | undefined): string | null {
  return stopAfter?.at(-1) ?? job.shotNames.at(-1) ?? null;
}

/** A short "as member" for log lines (empty for the flows' own role). */
export function asRole(role: string | null | undefined): string {
  return role ? ` as ${role}` : "";
}
