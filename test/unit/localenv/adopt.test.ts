// "Use that stack": adopting another checkout's compose project persists in localenv.json, survives Start and
// Stop (which refuse while adopted), routes ps/logs through `docker compose -p`, and emits localenv.changed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HttpError } from "../../../src/core/context.ts";
import { localEnvFile, LocalEnvServiceImpl } from "../../../src/localenv/service.ts";
import type { LocalEnvRunner, RunResult } from "../../../src/localenv/run.ts";
import type { Project } from "../../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";

const ok = (stdout: string): RunResult => ({ code: 0, output: stdout, stdout, timedOut: false, truncated: false });
const PS = JSON.stringify({ Names: "acme-postgres", Image: "pgvector/pgvector:pg17", Ports: "0.0.0.0:5432->5432/tcp", State: "running", Status: "Up 1 hour", Labels: "com.docker.compose.project=acme-bak,com.docker.compose.service=postgres,com.docker.compose.project.working_dir=/w/acme-bak" });

test("adopt persists, blocks Start and Stop, and routes ps through -p", async () => {
  const repo = createTempRepo({ "compose.yaml": "services:\n  db:\n    image: postgres:16\n", ".env": "DATABASE_URL=postgresql://u:p@localhost:5432/app\n" });
  const project = { id: "p1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main" } as unknown as Project;
  const ctx = createTestCtx({ projects: { get: () => project, config: () => null, list: () => [project] } as never });
  const calls: string[] = [];
  const run: LocalEnvRunner = async (file, args) => {
    const key = `${file} ${args.join(" ")}`;
    calls.push(key);
    if (key === "docker --version") return ok("Docker version 27.3.1, build x");
    if (key.startsWith("docker info")) return ok('{"ServerVersion":"27.3.1","OperatingSystem":"Docker Desktop","Name":"docker-desktop"}');
    if (key.startsWith("docker compose version")) return ok("2.29.7");
    if (key === "docker context show") return ok("desktop-linux");
    if (key.startsWith("docker ps")) return ok(`${PS}\n`);
    return ok("");
  };
  const svc = new LocalEnvServiceImpl(ctx, { run, platform: "linux" });
  const seen = await svc.stack("p1", { fresh: true });
  assert.equal(seen.owner, "other-checkout");
  assert.equal(seen.composeProject, "acme-bak");

  const status = await svc.adopt("p1", "acme-bak");
  assert.equal(status.adopted, "acme-bak");
  assert.equal(JSON.parse(readFileSync(localEnvFile(ctx.home, "p1"), "utf8")).adopted, "acme-bak");
  assert.ok(ctx.events.some((e) => e.type === "localenv.changed"));
  assert.ok(calls.some((c) => c.startsWith("docker compose -p acme-bak ps")), "ps goes through the adopted project");

  await assert.rejects(svc.start("p1", "up"), (e: unknown) => e instanceof HttpError && e.code === "adopted");
  await assert.rejects(svc.start("p1", "down", { confirm: true }), (e: unknown) => e instanceof HttpError && e.code === "adopted");
  assert.equal(JSON.parse(readFileSync(localEnvFile(ctx.home, "p1"), "utf8")).adopted, "acme-bak", "still adopted after Start and Stop");

  await assert.rejects(svc.adopt("p1", "nope"), (e: unknown) => e instanceof HttpError && e.status === 404);
  await assert.rejects(svc.stopOther("p1", { composeProject: "acme-bak" }), (e: unknown) => e instanceof HttpError && e.code === "confirm_required");
  const back = await svc.adopt("p1", null);
  assert.equal(back.adopted, null);
  ctx.cleanup();
});
