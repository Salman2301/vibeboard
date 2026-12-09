// Auto-seed with AI (Setup → Sign-ins), the parts the daemon and the web share: which roles a seed task creates
// accounts for, the email it suggests per role, when seeding is refused, and the status the Sign-ins card shows.
// Pure (no node imports): the web imports it too. Never carries a password.
import type { Id, ISODate, ProjectSetup, SetupRole, TaskState } from "./types.ts";

/** Emails a seed task suggests: <role>@vibeboard.test (".test" never reaches a real mailbox, RFC 2606). */
export const SEED_EMAIL_DOMAIN = "vibeboard.test";

/** The shortest password a seeded sign-in may have: vibeboard generates them random and long (seed.env). */
export const SEED_PASSWORD_MIN = 12;

/** The local environment a seed may run against (ctx.services.localEnv's summary), or null when none is known. */
export interface SeedLocalEnv {
  /** One line for prompts and the card, no env values: "Docker compose (compose.yaml); seed: npm run db:seed; env DATABASE_URL". */
  description: string;
  /** Set up in vibeboard.config.json `localEnv` (not only detected): what production-data projects need to seed. */
  configured: boolean;
  /**
   * Why its localEnv.env could reach a database that is not on this machine (the local env's own Seed rule,
   * src/localenv/config.ts seedTargetProblem; keys only), null when it points here. Production-data projects
   * need it null to seed.
   */
  targetProblem?: string | null;
}

/** The last accounts a seed task handed in: role ids and emails only. */
export interface SeedResult {
  taskId: Id;
  roles: string[];
  at: ISODate;
}

/** GET /api/p/:project/setup/seed: what the "Auto-seed with AI" button needs. */
export interface SeedStatus {
  /** The signed-in roles a seed creates accounts for. */
  roles: { id: string; title: string; email: string }[];
  /** Why seeding is refused now (production data without a local environment, no signed-in roles); null when it can start. */
  blocked: string | null;
  localEnv: SeedLocalEnv | null;
  /** The newest seed task of the project, if any. */
  task: { id: Id; number: number; state: TaskState; threadLink: string | null } | null;
  result: SeedResult | null;
}

/** The setup's signed-in roles (public and malformed ids left out), in setup order. */
export function seedRoles(setup: Pick<ProjectSetup, "roles"> | null | undefined): SetupRole[] {
  return (setup?.roles ?? []).filter((r) => !r.public && r.id !== "public" && /^[a-z][a-z0-9-]*$/.test(r.id));
}

/** The email a seed task suggests for a role: admin@vibeboard.test. */
export function seedEmail(roleId: string): string {
  return `${roleId}@${SEED_EMAIL_DOMAIN}`;
}

/**
 * Why a seed task may not run, or null. Seeding writes users into a database: with production data it needs a
 * local environment to write into instead (the project's own .env would reach real accounts).
 */
export function seedBlocked(setup: (Pick<ProjectSetup, "roles" | "productionData"> & Partial<Pick<ProjectSetup, "state" | "proposal">>) | null | undefined, localEnv: SeedLocalEnv | null): string | null {
  if (!seedRoles(setup).length) return "No signed-in roles: add one under Roles first.";
  // As isProductionData (../setup/store.ts): an unconfirmed proposal that says so counts too.
  const production = !!setup && (setup.productionData || (setup.state !== undefined && setup.state !== "ready" && setup.proposal?.productionData === true));
  if (production && !localEnv?.configured) return "This project runs against production data and has no local environment configured: seeding would create accounts in the live database. Set up the local environment on the setup page first (or turn production data off if it is not).";
  // The same rule as the local environment's own Seed: its env has to point at this machine.
  if (production && localEnv?.targetProblem) return `This project runs against production data, and the seed might not write into the local environment: ${localEnv.targetProblem}`;
  return null;
}

/** A seed task in these states is over: a new one may start (the daemon's FINAL_STATES). */
export const SEED_FINAL_STATES: readonly TaskState[] = ["applied", "discarded", "failed"];
/** The agent still works on it (or waits on an answer): it may hand in sign-ins any time. */
export const SEED_RUNNING_STATES: readonly TaskState[] = ["waiting-t3", "sending", "preparing", "working", "needs-you", "capturing"];

/**
 * Why "Auto-seed with AI" may not start a new task because the project's newest seed task is still open, or
 * null. One seed task is open at a time (the daemon refuses another with seed_running): one the agent finished
 * (review, no-changes, pr-open…) waits for the owner to apply or discard it first.
 */
export function seedOpenReason(task: { number: number; state: TaskState } | null | undefined): string | null {
  if (!task || SEED_FINAL_STATES.includes(task.state)) return null;
  if (SEED_RUNNING_STATES.includes(task.state)) return `Task #${task.number} is seeding the sign-ins already.`;
  return `Task #${task.number} (${task.state}) is still open: apply or discard it on its page, then seed again.`;
}

/** "Seeded 3 accounts: admin, member, viewer". */
export function seedResultLine(result: Pick<SeedResult, "roles">): string {
  const n = result.roles.length;
  return `Seeded ${n} account${n === 1 ? "" : "s"}${n ? `: ${result.roles.join(", ")}` : ""}`;
}
