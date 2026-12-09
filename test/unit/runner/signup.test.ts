// Fresh test accounts: unique plus-addresses per run, a redacted password, off by default, refused on production
// data without the local environment, the signups file and cleanup after a run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cleanupSignUps, freshEmail, readSignups, signUpBlock, signUpEnv, signupsFile, signupStats } from "../../../src/runner/signup.ts";
import { Redactor } from "../../../src/runner/redact.ts";
import type { ProjectSetup, SignUpSetting } from "../../../src/shared/types.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const sign = (patch: Partial<SignUpSetting> = {}): SignUpSetting => ({ enabled: true, domain: "example.com", localPart: "vb", cleanup: "after-run", ...patch });

function harness(setup: Partial<ProjectSetup>, opts: { useForCaptures?: boolean; mail?: string | null; cleaned?: string[] } = {}) {
  const cleanups: unknown[] = [];
  const ctx = createTestCtx({
    setup: { get: () => ({ productionData: false, state: "ready", proposal: null, ...setup }) as ProjectSetup } as never,
    localEnv: {
      summary: () => ({ useForCaptures: opts.useForCaptures ?? true }),
      mailApi: () => opts.mail ?? null,
      async cleanupSignups(_id: string, o: unknown) {
        cleanups.push(o);
        return { cleaned: 1, left: 0, skipped: null };
      },
    } as never,
  });
  return { ctx, cleanups };
}

test("freshEmail: a plus-address that is not taken", () => {
  const e = freshEmail({ domain: "example.com", localPart: "vb" });
  assert.match(e, /^vb\+r[a-z0-9]{4}@example\.com$/);
  const bytes = (n: number) => Buffer.alloc(n, 0);
  const taken = new Set([freshEmail({ domain: "example.com", localPart: "vb" }, new Set(), bytes)]);
  assert.notEqual(freshEmail({ domain: "example.com", localPart: "vb" }, taken, bytes), [...taken][0]);
});

test("off by default: no env, nothing written", () => {
  const { ctx } = harness({});
  assert.equal(signUpBlock(ctx, "p1"), "off");
  assert.deepEqual(signUpEnv(ctx, "p1", "run1"), {});
  ctx.cleanup();
});

test("on: unique email per run, redacted password, name, run id, mail api; recorded in signups.jsonl", () => {
  const { ctx } = harness({ signUp: sign() }, { mail: "http://localhost:8025" });
  const a = signUpEnv(ctx, "p1", "run1");
  const b = signUpEnv(ctx, "p1", "run2");
  assert.notEqual(a.VB_SIGNUP_EMAIL, b.VB_SIGNUP_EMAIL);
  assert.match(a.VB_SIGNUP_EMAIL, /^vb\+r\w{4}@example\.com$/);
  assert.equal(a.VB_RUN_ID, "run1");
  assert.equal(a.VB_MAIL_API, "http://localhost:8025");
  assert.ok(a.VB_SIGNUP_NAME);
  const redactor = new Redactor([]);
  redactor.addEnv(a);
  assert.ok(!redactor.redact(`password ${a.VB_SIGNUP_PASSWORD}`).includes(a.VB_SIGNUP_PASSWORD), "VB_SIGNUP_PASSWORD is redacted by name");
  const records = readSignups(signupsFile(ctx.home, "p1"));
  assert.deepEqual(records.map((r) => r.runId), ["run1", "run2"]);
  assert.ok(!readFileSync(signupsFile(ctx.home, "p1"), "utf8").includes(a.VB_SIGNUP_PASSWORD), "the password is never written");
  assert.deepEqual(signupStats(signupsFile(ctx.home, "p1")), { issued: 2, pending: 2 });
  ctx.cleanup();
});

test("production data without the local environment in use: refused", () => {
  const { ctx } = harness({ signUp: sign(), productionData: true }, { useForCaptures: false });
  const lines: string[] = [];
  assert.deepEqual(signUpEnv(ctx, "p1", "run1", (l) => lines.push(l)), {});
  assert.match(lines[0], /production data/);
  const ok = harness({ signUp: sign(), productionData: true }, { useForCaptures: true });
  assert.ok(signUpEnv(ok.ctx, "p1", "run1").VB_SIGNUP_EMAIL);
  ctx.cleanup();
  ok.ctx.cleanup();
});

test("cleanup after the run only when cleanup is after-run and the run issued an account", async () => {
  const { ctx, cleanups } = harness({ signUp: sign() });
  signUpEnv(ctx, "p1", "run1");
  await cleanupSignUps(ctx, "p1", "run0");
  assert.equal(cleanups.length, 0);
  await cleanupSignUps(ctx, "p1", "run1");
  assert.deepEqual(cleanups, [{ runId: "run1", confirm: true }]);
  const manual = harness({ signUp: sign({ cleanup: "manual" }) });
  signUpEnv(manual.ctx, "p1", "run1");
  await cleanupSignUps(manual.ctx, "p1", "run1");
  assert.equal(manual.cleanups.length, 0);
  ctx.cleanup();
  manual.ctx.cleanup();
});
