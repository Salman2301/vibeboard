// Fresh test accounts for sign-up and onboarding flows (Setup → Sign-ins). When the owner turns it on, every run
// gets its own plus-address and a random password as env: VB_SIGNUP_EMAIL, VB_SIGNUP_PASSWORD (redacted by its
// name), VB_SIGNUP_NAME, VB_RUN_ID and VB_MAIL_API when the stack has an inbox. Issued emails are appended to
// <home>/projects/<id>/signups.jsonl; after the run (or on "Clean up now") localEnv.cleanup deletes them.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ctx } from "../core/context.ts";
import { now } from "../core/util.ts";
import { isProductionData } from "../setup/store.ts";
import type { Id, SignUpSetting } from "../shared/types.ts";

export interface SignUpRecord {
  runId: string;
  email: string;
  issuedAt: string;
  cleanedAt: string | null;
}

export const signupsFile = (home: string, projectId: Id): string => join(home, "projects", projectId, "signups.jsonl");

/** Issued accounts, oldest first; a later "cleaned" line marks the email as deleted. */
export function readSignups(file: string): SignUpRecord[] {
  if (!existsSync(file)) return [];
  const byEmail = new Map<string, SignUpRecord>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<SignUpRecord>;
      if (typeof r.email !== "string") continue;
      const prev = byEmail.get(r.email);
      if (typeof r.runId === "string") byEmail.set(r.email, { runId: r.runId, email: r.email, issuedAt: r.issuedAt ?? "", cleanedAt: null });
      else if (prev && r.cleanedAt) prev.cleanedAt = r.cleanedAt;
    } catch {}
  }
  return [...byEmail.values()];
}

export function markCleaned(file: string, emails: string[]): void {
  if (!emails.length) return;
  mkdirSync(dirname(file), { recursive: true });
  const at = now();
  appendFileSync(file, emails.map((email) => JSON.stringify({ email, cleanedAt: at })).join("\n") + "\n", { mode: 0o600 });
}

export function signupStats(file: string): { issued: number; pending: number } {
  const all = readSignups(file);
  return { issued: all.length, pending: all.filter((r) => !r.cleanedAt).length };
}

const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** `vb+r7k2@example.com`: a fresh tag per run, never one already issued. */
export function freshEmail(sign: Pick<SignUpSetting, "domain" | "localPart">, taken: ReadonlySet<string> = new Set(), bytes: (n: number) => Buffer = randomBytes): string {
  for (let size = 4; ; size++) {
    for (let i = 0; i < 20; i++) {
      const tag = [...bytes(size)].map((b) => ALPHABET[b % ALPHABET.length]).join("");
      const email = `${sign.localPart || "vb"}+r${tag}@${sign.domain}`;
      if (!taken.has(email)) return email;
    }
  }
}

export const randomPassword = (): string => `Vb-${randomBytes(12).toString("base64url")}9!`;

type Deps = Pick<Ctx, "home" | "services" | "log">;

/** Why a run gets no fresh account, or null: off, or production data without the local environment in use. */
export function signUpBlock(ctx: Deps, projectId: Id): string | null {
  let setup;
  try {
    setup = ctx.services.setup?.get(projectId);
  } catch {
    return "off";
  }
  if (!setup?.signUp?.enabled) return "off";
  if (isProductionData(setup)) {
    let local = false;
    try {
      local = ctx.services.localEnv?.summary(projectId).useForCaptures === true;
    } catch {}
    if (!local) return "The setup says this app runs against production data and captures do not use the local environment, so no fresh accounts are made.";
  }
  return null;
}

/** The env of one run's fresh account ({} when off or refused); the email is recorded for cleanup. */
export function signUpEnv(ctx: Deps, projectId: Id, runId: string, say: (line: string) => void = () => {}): Record<string, string> {
  const blocked = signUpBlock(ctx, projectId);
  if (blocked) {
    if (blocked !== "off") say(`sign-up accounts: ${blocked}`);
    return {};
  }
  const sign = ctx.services.setup!.get(projectId).signUp!;
  const file = signupsFile(ctx.home, projectId);
  const email = freshEmail(sign, new Set(readSignups(file).map((r) => r.email)));
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ runId, email, issuedAt: now() })}\n`, { mode: 0o600 });
  const env: Record<string, string> = { VB_SIGNUP_EMAIL: email, VB_SIGNUP_PASSWORD: randomPassword(), VB_SIGNUP_NAME: `Vibeboard ${email.split("@")[0].split("+")[1] ?? "tester"}`, VB_RUN_ID: runId };
  const mail = ctx.services.localEnv?.mailApi(projectId);
  if (mail) env.VB_MAIL_API = mail;
  say(`sign-up account for this run: ${email}`);
  return env;
}

/** After a run: delete its fresh account with localEnv.cleanup (only when cleanup is "after-run"). Never throws. */
export async function cleanupSignUps(ctx: Deps, projectId: Id, runId: string, say: (line: string) => void = () => {}): Promise<void> {
  try {
    const sign = ctx.services.setup?.get(projectId).signUp;
    if (!sign?.enabled || sign.cleanup !== "after-run") return;
    if (!readSignups(signupsFile(ctx.home, projectId)).some((r) => r.runId === runId && !r.cleanedAt)) return;
    const res = await ctx.services.localEnv?.cleanupSignups(projectId, { runId, confirm: true });
    if (res?.skipped) say(`sign-up cleanup skipped: ${res.skipped}`);
    else if (res) say(`sign-up cleanup: ${res.cleaned} account(s) deleted`);
  } catch (error) {
    say(`sign-up cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
