// The project's setup on disk: <home>/projects/<id>/setup.json, mode 0600 like accounts.json (it names the
// roles and where their test accounts come from). Kept in vibeboard's data folder, never in the repo.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Id, ProjectSetup } from "../shared/types.ts";

interface SetupFile extends ProjectSetup {
  version: 1;
}

export function setupFile(home: string, projectId: Id): string {
  return join(home, "projects", projectId, "setup.json");
}

/** The stored setup, or null when the project has none yet. */
export function readSetup(file: string): ProjectSetup | null {
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const data = parsed as Partial<SetupFile> | null;
  if (!data || typeof data !== "object" || typeof data.state !== "string") throw new Error(`${file} needs a "state"`);
  const { version: _version, ...setup } = data;
  return {
    projectId: setup.projectId ?? "",
    state: setup.state ?? "new",
    initTaskId: setup.initTaskId ?? null,
    proposal: setup.proposal ?? null,
    roles: Array.isArray(setup.roles) ? setup.roles : [],
    environments: Array.isArray(setup.environments) ? setup.environments : [],
    budget: typeof setup.budget === "number" ? setup.budget : 20,
    productionData: setup.productionData === true,
    ...(Array.isArray(setup.captureHide) ? { captureHide: setup.captureHide.filter((s): s is string => typeof s === "string" && !!s.trim()) } : {}),
    ...(setup.signUp && typeof setup.signUp === "object" ? { signUp: setup.signUp } : {}),
    ...(setup.onboarding && typeof setup.onboarding === "object" ? { onboarding: setup.onboarding } : {}),
    confirmedAt: setup.confirmedAt ?? null,
    updatedAt: setup.updatedAt ?? new Date(0).toISOString(),
  };
}

/**
 * Whether prompts and maps treat the project's data as production data. Until the owner confirms the setup,
 * the init task's proposal counts too: a project is not safe to write to just because nobody has clicked
 * Confirm yet.
 */
export function isProductionData(setup: ProjectSetup | null | undefined): boolean {
  if (!setup) return false;
  if (setup.productionData) return true;
  return setup.state !== "ready" && setup.proposal?.productionData === true;
}

export function writeSetup(file: string, setup: ProjectSetup): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const data: SetupFile = { version: 1, ...setup };
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}
