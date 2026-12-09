// Part E6 calls: the local stack, database tools, fresh sign-up accounts and the Get started checklist
// (the rest of the local-env calls stay in client.ts).
//   import { localenvApi } from "../api/localenv";
//   const stack = await localenvApi.stack(slug);
import type { DbInfo, DbMigrations, DbResult, DbSchema } from "../../../src/shared/db";
import type { LocalEnvStatus, StackStatus } from "../../../src/shared/localenv";
import type { Onboarding, OnboardingStepId } from "../../../src/shared/onboarding";
import { enc, qs, request } from "./client";

const p = (project: string): string => `/api/p/${enc(project)}`;

export const localenvApi = {
  stack: (project: string, fresh = false) => request<StackStatus>("GET", `${p(project)}/local-env/stack${qs({ fresh: fresh ? 1 : undefined })}`),
  stacks: () => request<StackStatus[]>("GET", "/api/local-env/stacks"),
  /** "Use that stack": null goes back to the project's own. */
  adopt: (project: string, composeProject: string | null) => request<LocalEnvStatus>("PUT", `${p(project)}/local-env/adopt`, { composeProject }),
  stopOther: (project: string, composeProject: string) => request<LocalEnvStatus>("POST", `${p(project)}/local-env/stop-other`, { composeProject, confirm: true }),
  migrate: (project: string) => request<LocalEnvStatus>("POST", `${p(project)}/local-env/migrate`, { confirm: true }),
  cleanupSignups: (project: string) => request<{ cleaned: number; left: number }>("POST", `${p(project)}/local-env/cleanup-signups`, { confirm: true }),

  db: (project: string) => request<DbInfo>("GET", `${p(project)}/db`),
  dbSchema: (project: string) => request<DbSchema>("GET", `${p(project)}/db/schema`),
  dbQuery: (project: string, sql: string, write = false) => request<DbResult>("POST", `${p(project)}/db/query`, { sql, write, confirm: write }),
  dbMigrations: (project: string) => request<DbMigrations>("GET", `${p(project)}/db/migrations`),

  onboarding: (project: string) => request<Onboarding>("GET", `${p(project)}/onboarding`),
  onboardingRun: (project: string, from?: OnboardingStepId) => request<Onboarding>("POST", `${p(project)}/onboarding/run`, from ? { from } : {}),
  onboardingSkip: (project: string, step: OnboardingStepId, skip = true) => request<Onboarding>("POST", `${p(project)}/onboarding/skip`, { step, skip }),
};
