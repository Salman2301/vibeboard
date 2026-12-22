// The JDK Maestro runs on. Maestro's launcher takes $JAVA_HOME, else whatever `java` is on PATH, which on
// macOS is java_home's default: that can be a JDK this machine cannot start (an x86_64 build with no
// Rosetta: "Bad CPU type in executable"). vibeboard hands Maestro the first JDK that actually starts.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const MIN_JAVA = 17;

export interface JavaCandidate {
  home: string;
  via: string;
}

/** Where a JDK may be, in the order vibeboard trusts them. */
export function javaCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): JavaCandidate[] {
  const out: JavaCandidate[] = [];
  if (env.JAVA_HOME) out.push({ home: env.JAVA_HOME, via: "JAVA_HOME" });
  if (platform === "darwin") {
    const res = spawnSync("/usr/libexec/java_home", ["-v", String(MIN_JAVA)], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    if (res.status === 0 && res.stdout.trim()) out.push({ home: res.stdout.trim(), via: "java_home" });
  }
  for (const home of ["/opt/homebrew/opt/openjdk@17", "/usr/local/opt/openjdk@17", "/opt/homebrew/opt/openjdk", "/usr/local/opt/openjdk"]) out.push({ home, via: "Homebrew" });
  // Android Studio ships a JDK (its JBR): enough for Maestro and avdmanager on a machine set up for Android.
  const studio = platform === "darwin" ? ["/Applications/Android Studio.app/Contents/jbr/Contents/Home"] : platform === "linux" ? ["/opt/android-studio/jbr", ...(env.HOME ? [join(env.HOME, "android-studio", "jbr")] : [])] : [];
  for (const home of studio) out.push({ home, via: "Android Studio" });
  return out;
}

/** Runs `<home>/bin/java -version`: its major version, or why it does not start. */
export function probeJava(home: string): { major: number } | { error: string } {
  const java = join(home, "bin", "java");
  if (!existsSync(java)) return { error: "no bin/java" };
  const res = spawnSync(java, ["-version"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  // EBADARCH (86): built for another CPU, e.g. an x86_64 JDK on Apple silicon without Rosetta.
  if (res.error) return { error: (res.error as NodeJS.ErrnoException).errno === -86 ? "Bad CPU type in executable (built for another architecture)" : res.error.message };
  const out = `${res.stderr ?? ""}${res.stdout ?? ""}`;
  const match = /version "(\d+)(?:\.(\d+))?/.exec(out);
  if (res.status !== 0 || !match) return { error: out.trim().split("\n")[0] || `exit ${res.status}` };
  // Java 8 and older report "1.8".
  return { major: match[1] === "1" ? Number(match[2]) : Number(match[1]) };
}

export interface JavaFound {
  pick: (JavaCandidate & { major: number }) | null;
  /** Candidates before the pick that exist but do not start, or are too old. */
  skipped: (JavaCandidate & { reason: string })[];
}

export function findJava(candidates: JavaCandidate[] = javaCandidates()): JavaFound {
  const skipped: JavaFound["skipped"] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.home) || !existsSync(join(candidate.home, "bin", "java"))) continue;
    seen.add(candidate.home);
    const probe = probeJava(candidate.home);
    if ("major" in probe && probe.major >= MIN_JAVA) return { pick: { ...candidate, major: probe.major }, skipped };
    skipped.push({ ...candidate, reason: "major" in probe ? `Java ${probe.major} (needs ${MIN_JAVA}+)` : probe.error });
  }
  return { pick: null, skipped };
}

let cached: string | null | undefined;

/** The JDK to give Maestro when neither the app config nor the environment names one; looked up once. */
export function workingJavaHome(): string | null {
  if (cached === undefined) cached = findJava().pick?.home ?? null;
  return cached;
}
