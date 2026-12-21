// The stack resolver: compose project names, docker ps labels and ports, the containers publishing a project's
// service URLs, owner (this, other-checkout, unmanaged, none), conflicts, adopted and the chip's line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { composeProjectName, hostPort, kindOf, parseDockerPs, parseLabels, parsePorts, readTargets, resolveStack } from "../../../src/localenv/stack.ts";
import type { LocalEnvRunner, RunResult } from "../../../src/localenv/run.ts";
import { createTempRepo } from "../../helpers/ctx.ts";

const ok = (stdout: string): RunResult => ({ code: 0, output: stdout, stdout, timedOut: false, truncated: false });

function ps(name: string, image: string, ports: string, project: string | null, state = "running"): string {
  const labels = project ? `com.docker.compose.project=${project},com.docker.compose.service=${name.replace(/^.*-(\w+)$/, "$1")},com.docker.compose.project.working_dir=/work/${project}` : "org.x=y";
  return JSON.stringify({ Names: name, Image: image, Ports: ports, State: state, Status: state === "running" ? "Up 2 minutes (healthy)" : "Exited (0)", Labels: labels });
}
const fake = (lines: string[]): LocalEnvRunner => async () => ok(`${lines.join("\n")}\n`);

const files = { "docker-compose.yml": "services:\n  db:\n    image: postgres:17\n    container_name: acme-postgres\n", ".env": "DATABASE_URL=postgresql://u:secret@127.0.0.1:5432/app\nREDIS_URL=redis://127.0.0.1:6379\nMAIL_API=http://localhost:8025\nNEXTAUTH_URL=http://localhost:3000\nMAIL_SMTP_HOST=127.0.0.1\nMAIL_SMTP_PORT=1025\n" };

test("parsing: labels with commas, published ports, kinds, host and port", () => {
  assert.deepEqual(parseLabels("a=b,com.docker.compose.project=x,note=1,2,c=d"), { a: "b", "com.docker.compose.project": "x", note: "1,2", c: "d" });
  assert.deepEqual(parsePorts("0.0.0.0:5432->5432/tcp, [::]:5432->5432/tcp, 1110/tcp, 0.0.0.0:8025->8025/tcp"), [{ host: 5432, container: 5432 }, { host: 8025, container: 8025 }]);
  assert.equal(kindOf("pgvector/pgvector:pg17"), "postgres");
  assert.equal(kindOf("axllent/mailpit:latest"), "mail");
  assert.equal(kindOf("redis:7-alpine"), "redis");
  assert.deepEqual(hostPort("postgresql://u:p@localhost/app"), { host: "localhost", port: 5432 });
  assert.deepEqual(hostPort("127.0.0.1:6379"), { host: "127.0.0.1", port: 6379 });
  assert.equal(hostPort("not a url"), null);
  assert.equal(parseDockerPs(ps("a-db-1", "postgres:16", "", "a")).length, 1);
});

test("compose project name: name:, COMPOSE_PROJECT_NAME, then the folder", () => {
  const named = createTempRepo({ "compose.yaml": "name: My_App\nservices: {}\n" });
  assert.equal(composeProjectName(named.root, ["compose.yaml"]), "my_app");
  const env = createTempRepo({ ".env": "COMPOSE_PROJECT_NAME=fromenv\n" });
  assert.equal(composeProjectName(env.root, []), "fromenv");
  const plain = createTempRepo({ "a.txt": "x" });
  assert.match(composeProjectName(plain.root, []), /^[a-z0-9_-]+$/);
});

test("targets: host and port of service URLs only, never the app's own dev server", () => {
  const repo = createTempRepo(files);
  const targets = readTargets(repo.root, {}, (p) => p === 8025);
  const keys = targets.map((t) => `${t.key}:${t.port}`).sort();
  assert.deepEqual(keys, ["DATABASE_URL:5432", "MAIL_API:8025", "MAIL_SMTP_HOST:1025", "REDIS_URL:6379"]);
});

test("another checkout holds the ports: owner other-checkout, its project and folder, green line", async () => {
  const repo = createTempRepo(files);
  const run = fake([
    ps("acme-postgres", "pgvector/pgvector:pg17", "0.0.0.0:5432->5432/tcp", "acme-bak"),
    ps("acme-redis", "redis:7-alpine", "0.0.0.0:6379->6379/tcp", "acme-bak"),
    ps("acme-mailpit", "axllent/mailpit:latest", "0.0.0.0:1025->1025/tcp, 0.0.0.0:8025->8025/tcp", "acme-bak"),
  ]);
  const s = await resolveStack({ projectId: "p", root: repo.root, composeFiles: ["docker-compose.yml"], env: {}, adopted: null, dockerRunning: true, run });
  assert.equal(s.owner, "other-checkout");
  assert.equal(s.composeProject, "acme-bak");
  assert.equal(s.ownProject, composeProjectName(repo.root, ["docker-compose.yml"]));
  assert.equal(s.stackDir, "/work/acme-bak");
  assert.equal(s.targets.find((t) => t.key === "DATABASE_URL")?.composeProject, "acme-bak");
  assert.ok(s.targets.some((t) => t.port === 8025 && t.container === "acme-mailpit"));
  assert.equal(s.up, 3);
  assert.equal(s.tone, "green");
  assert.equal(s.line, `${s.ownProject} · pg :5432 · redis · mail · 3/3`);
  assert.match(s.notes[0], /container_name/);
  assert.equal(s.conflicts.length, 0);
  assert.ok(!JSON.stringify(s).includes("secret"), "no env values in the status");
});

test("our own stack, partly down: amber; adopted keeps the other project's view; no docker: off", async () => {
  const repo = createTempRepo(files);
  const mine = composeProjectName(repo.root, ["docker-compose.yml"]);
  const lines = [ps(`${mine}-db-1`, "postgres:17", "0.0.0.0:5432->5432/tcp", mine), ps(`${mine}-redis-1`, "redis:7", "", mine, "exited"), ps("other-db-1", "postgres:17", "0.0.0.0:5433->5432/tcp", "other")];
  const base = { projectId: "p", root: repo.root, composeFiles: ["docker-compose.yml"], env: {}, dockerRunning: true, run: fake(lines) };
  const own = await resolveStack({ ...base, adopted: null });
  assert.equal(own.owner, "this");
  assert.equal(own.tone, "amber");
  assert.equal(own.line, `${mine} · pg :5432 · 1/2`);
  const adopted = await resolveStack({ ...base, adopted: "other" });
  assert.equal(adopted.composeProject, "other");
  assert.equal(adopted.services.length, 1);
  const off = await resolveStack({ ...base, adopted: null, dockerRunning: false });
  assert.equal(off.tone, "off");
  assert.match(off.line, /Docker is off/);
  const none = await resolveStack({ ...base, adopted: null, run: fake([]) });
  assert.equal(none.owner, "none");
  assert.match(none.line, /not running/);
});

test("an unmanaged container holding the port is reported as unmanaged; ours up and theirs on a port is a conflict", async () => {
  const repo = createTempRepo(files);
  const mine = composeProjectName(repo.root, ["docker-compose.yml"]);
  const unmanaged = await resolveStack({ projectId: "p", root: repo.root, composeFiles: [], env: {}, adopted: null, dockerRunning: true, run: fake([ps("my-pg", "postgres:16", "0.0.0.0:5432->5432/tcp", null)]) });
  assert.equal(unmanaged.owner, "unmanaged");
  const mixed = await resolveStack({ projectId: "p", root: repo.root, composeFiles: ["docker-compose.yml"], env: {}, adopted: null, dockerRunning: true, run: fake([ps(`${mine}-redis-1`, "redis:7", "0.0.0.0:6379->6379/tcp", mine), ps("x-pg", "postgres:16", "0.0.0.0:5432->5432/tcp", "x")]) });
  assert.equal(mixed.owner, "this");
  assert.deepEqual(mixed.conflicts.map((c) => c.port), [5432]);
  assert.equal(mixed.tone, "red");
});

test("vibeboard's own Postgres (outside compose) is this project's stack, not an unmanaged conflict", async () => {
  const repo = createTempRepo({ "package.json": "{}" });
  const env = { POSTGRES_URL: "postgres://postgres:postgres@127.0.0.1:55476/postgres" };
  const run = fake([ps("vibeboard-app-abc123-postgres", "postgres:17-alpine", "127.0.0.1:55476->5432/tcp", null)]);
  const s = await resolveStack({ projectId: "p", root: repo.root, composeFiles: [], env, adopted: null, dockerRunning: true, run, ownContainers: ["vibeboard-app-abc123-postgres"] });
  assert.equal(s.owner, "this");
  assert.deepEqual(s.conflicts, []);
  assert.deepEqual(s.services.map((x) => x.container), ["vibeboard-app-abc123-postgres"]);
  const without = await resolveStack({ projectId: "p", root: repo.root, composeFiles: [], env, adopted: null, dockerRunning: true, run });
  assert.equal(without.owner, "unmanaged");
});
