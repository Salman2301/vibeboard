// Maestro gets the first JDK that starts: a default JDK this machine cannot run is skipped, with the reason.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findJava, javaCandidates } from "../../../src/runner/java.ts";
import { javaLaunchProblem, maestroEnv } from "../../../src/runner/maestro.ts";

function jdk(root: string, name: string, script: string): string {
  const home = join(root, name);
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(join(home, "bin", "java"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(home, "bin", "java"), 0o755);
  return home;
}

test("findJava skips a JDK that does not start or is too old, and picks the next one", () => {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-java-"));
  try {
    const broken = jdk(root, "x86", 'echo "Bad CPU type in executable" >&2; exit 1');
    const old = jdk(root, "eleven", 'echo \'openjdk version "11.0.19"\' >&2');
    const good = jdk(root, "seventeen", 'echo \'openjdk version "17.0.20.1" 2026-08-18\' >&2');
    const found = findJava([
      { home: broken, via: "java_home" },
      { home: join(root, "missing"), via: "Homebrew" },
      { home: old, via: "Homebrew" },
      { home: good, via: "Homebrew" },
    ]);
    assert.deepEqual(found.pick, { home: good, via: "Homebrew", major: 17 });
    assert.deepEqual(found.skipped.map((s) => [s.via, s.reason]), [["java_home", "Bad CPU type in executable"], ["Homebrew", "Java 11 (needs 17+)"]]);
    assert.equal(findJava([{ home: broken, via: "java_home" }]).pick, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("maestroEnv: the app's javaHome wins, else the working JDK, even over a JAVA_HOME that does not start", () => {
  const saved = process.env.JAVA_HOME;
  delete process.env.JAVA_HOME;
  try {
    assert.equal(maestroEnv({ maestro: { javaHome: "/cfg" } } as never, () => "/found").JAVA_HOME, "/cfg");
    assert.equal(maestroEnv({} as never, () => "/found").JAVA_HOME, "/found");
    assert.equal(maestroEnv({} as never, () => null).JAVA_HOME, undefined);
    // The daemon inherited a JAVA_HOME of an x86_64 JDK on Apple silicon: findJava skipped it for a working one.
    process.env.JAVA_HOME = "/x86-jdk";
    assert.equal(maestroEnv({} as never, () => "/found").JAVA_HOME, "/found");
    // Nothing starts: the environment's stays (Maestro's own error, then javaLaunchProblem, say why).
    assert.equal(maestroEnv({} as never, () => null).JAVA_HOME, "/x86-jdk");
  } finally {
    if (saved === undefined) delete process.env.JAVA_HOME;
    else process.env.JAVA_HOME = saved;
  }
});

test("findJava tries the environment's JAVA_HOME first and keeps it when it starts", () => {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-java-"));
  try {
    const mine = jdk(root, "mine", 'echo \'openjdk version "21.0.1"\' >&2');
    const other = jdk(root, "other", 'echo \'openjdk version "17.0.2"\' >&2');
    const candidates = javaCandidates({ JAVA_HOME: mine }, "linux");
    assert.deepEqual(candidates[0], { home: mine, via: "JAVA_HOME" });
    assert.equal(findJava([...candidates.slice(0, 1), { home: other, via: "Homebrew" }]).pick?.home, mine);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("javaLaunchProblem names the JDK Maestro could not start and how to fix it", () => {
  const out = "/Users/me/.maestro/bin/maestro: line 260: /Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home/bin/java: Undefined error: 0";
  const message = javaLaunchProblem(out) ?? "";
  assert.match(message, /^Maestro could not start Java at \/Library\/Java\/JavaVirtualMachines\/temurin-17\.jdk\/Contents\/Home\/bin\/java \(Undefined error: 0\)/);
  assert.match(message, /maestro\.javaHome/);
  assert.match(javaLaunchProblem("/opt/jdk/bin/java: Bad CPU type in executable") ?? "", /Bad CPU type/);
  assert.equal(javaLaunchProblem("Element not found: Text matching regex: Sign in"), null);
});
