// dockerStatus: version/compose/info parsing, the runtime guess, and the install/start hints per state.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeDocker, dockerStatus, guessRuntime, parseComposeVersion, parseDockerInfo, parseDockerVersion } from "../../../src/localenv/docker.ts";
import type { LocalEnvRunner, RunResult } from "../../../src/localenv/run.ts";

const ok = (stdout: string): RunResult => ({ code: 0, output: stdout, stdout, timedOut: false, truncated: false });
const fail = (output: string, code = 1): RunResult => ({ code, output, stdout: "", timedOut: false, truncated: false });

function fakeRun(answers: Record<string, RunResult>): LocalEnvRunner & { calls: string[] } {
  const calls: string[] = [];
  const run: LocalEnvRunner = async (file, args) => {
    const key = `${file} ${args.join(" ")}`;
    calls.push(key);
    const hit = Object.entries(answers).find(([k]) => key.startsWith(k));
    return hit ? hit[1] : fail(`${file}: command not found`, 127);
  };
  return Object.assign(run, { calls });
}

test("parses docker and compose versions", () => {
  assert.equal(parseDockerVersion("Docker version 27.3.1, build ce12230"), "27.3.1");
  assert.equal(parseDockerVersion("nonsense"), null);
  assert.equal(parseComposeVersion("2.29.7\n"), "2.29.7");
  assert.equal(parseComposeVersion("v2.30.0-desktop.1"), "2.30.0");
  assert.equal(parseComposeVersion("docker-compose version 1.29.2, build 5becea4c"), null, "compose v1 is not compose v2");
});

test("parses docker info json and guesses the runtime", () => {
  const info = parseDockerInfo('{"ServerVersion":"27.3.1","OperatingSystem":"Docker Desktop","Name":"docker-desktop"}');
  assert.equal(info?.ServerVersion, "27.3.1");
  assert.equal(guessRuntime("desktop-linux", info, "darwin"), "docker-desktop");
  assert.equal(guessRuntime("orbstack", { OperatingSystem: "OrbStack" }, "darwin"), "orbstack");
  assert.equal(guessRuntime("colima", { Name: "colima" }, "darwin"), "colima");
  assert.equal(guessRuntime("rancher-desktop", null, "darwin"), "rancher-desktop");
  assert.equal(guessRuntime("default", { OperatingSystem: "Ubuntu 24.04" }, "linux"), "docker-engine");
  assert.equal(guessRuntime("default", null, "darwin"), null);
  assert.equal(parseDockerInfo("Cannot connect to the Docker daemon"), null);
});

test("not installed on macOS: install hints with brew and the download link", async () => {
  const status = await dockerStatus(fakeRun({}), { platform: "darwin", apps: [] });
  assert.equal(status.installed, false);
  assert.equal(status.running, false);
  assert.match(status.problem ?? "", /not installed/);
  const commands = status.hints.map((h) => h.command);
  assert.ok(commands.includes("brew install --cask docker"));
  assert.ok(commands.includes("brew install orbstack"));
  assert.ok(commands.includes("brew install colima docker docker-compose && colima start"));
  assert.ok(status.hints.some((h) => h.url?.includes("docker.com")));
});

test("Docker Desktop installed but the CLI missing: start it", () => {
  const status = describeDocker({ version: fail("not found", 127), info: null, compose: null, context: null }, "darwin", ["docker-desktop"]);
  assert.equal(status.runtime, "docker-desktop");
  assert.equal(status.hints[0].command, "open -a Docker");
});

test("installed but not running: start hints for the runtime", async () => {
  const run = fakeRun({
    "docker --version": ok("Docker version 27.3.1, build ce12230\n"),
    "docker info": fail("Cannot connect to the Docker daemon at unix:///Users/x/.colima/default/docker.sock"),
    "docker compose version": ok("2.29.7\n"),
    "docker context show": ok("colima\n"),
  });
  const status = await dockerStatus(run, { platform: "darwin", apps: [] });
  assert.equal(status.installed, true);
  assert.equal(status.running, false);
  assert.equal(status.runtime, "colima");
  assert.match(status.problem ?? "", /not running/);
  assert.deepEqual(status.hints.map((h) => h.command), ["colima start"]);
  assert.ok(run.calls.some((c) => c.startsWith("docker info --format")));
});

test("running without compose v2 on Linux: the compose plugin hint", () => {
  const status = describeDocker(
    {
      version: { code: 0, output: "Docker version 26.1.0, build 9714adc" },
      info: { code: 0, output: '{"ServerVersion":"26.1.0","OperatingSystem":"Ubuntu 24.04 LTS","Name":"box"}', timedOut: false },
      compose: { code: 1, output: "docker: 'compose' is not a docker command." },
      context: { code: 0, output: "default" },
    },
    "linux",
  );
  assert.equal(status.running, true);
  assert.equal(status.runtime, "docker-engine");
  assert.equal(status.compose.available, false);
  assert.match(status.hints[0].command ?? "", /docker-compose-plugin/);
});

test("all good: no problem, no hints", () => {
  const status = describeDocker(
    {
      version: { code: 0, output: "Docker version 27.3.1, build ce12230" },
      info: { code: 0, output: '{"ServerVersion":"27.3.1","OperatingSystem":"OrbStack","Name":"orbstack"}', timedOut: false },
      compose: { code: 0, output: "2.29.7" },
      context: { code: 0, output: "orbstack" },
    },
    "darwin",
  );
  assert.equal(status.problem, null);
  assert.deepEqual(status.hints, []);
  assert.equal(status.runtimeLabel, "OrbStack");
  assert.equal(status.serverVersion, "27.3.1");
});

test("an engine that does not answer in time counts as not running", () => {
  const status = describeDocker({ version: { code: 0, output: "Docker version 27.3.1" }, info: { code: null, output: "", timedOut: true }, compose: { code: 0, output: "2.29.7" }, context: { code: 0, output: "desktop-linux" } }, "darwin");
  assert.equal(status.running, false);
  assert.match(status.problem ?? "", /did not answer in time/);
  assert.equal(status.hints[0].command, "open -a Docker");
});
