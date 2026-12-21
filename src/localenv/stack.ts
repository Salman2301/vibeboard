// Which stack is a project connected to? The compose project name (compose `name:`, COMPOSE_PROJECT_NAME or the
// folder name), `docker ps` by compose label, and for every service URL in localEnv.env and the copied .env files
// (host and port only, never the value) the container that publishes that port, with its compose project and
// folder. Pure apart from the injected runner and the files it reads, so it is unit-tested with fakes.
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { StackConflict, StackKind, StackService, StackStatus, StackTarget } from "../shared/localenv.ts";
import { isServiceVar } from "./config.ts";
import type { LocalEnvRunner } from "./run.ts";

const PROJECT = "com.docker.compose.project";
const SERVICE = "com.docker.compose.service";
const WORKDIR = "com.docker.compose.project.working_dir";
const ENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local"];
// Keys that name a backing service even when the value is a bare host or an http URL.
const EXTRA_KEY = /(MAIL|SMTP|S3|MINIO|STORAGE|ELASTIC|OPENSEARCH|KAFKA|QUEUE|BROKER|CACHE|MEILI|QDRANT|WEAVIATE|CLICKHOUSE|LOCALSTACK)/i;
const DEFAULT_PORT: Record<string, number> = { postgres: 5432, postgresql: 5432, mysql: 3306, mariadb: 3306, redis: 6379, rediss: 6379, mongodb: 27017, amqp: 5672, amqps: 5671 };

export interface PsContainer {
  name: string;
  image: string;
  state: string;
  status: string;
  ports: { host: number; container: number }[];
  labels: Record<string, string>;
}

/** `Labels` of `docker ps --format json`: "a=b,c=d" (values can hold commas, so split before the next key=). */
export function parseLabels(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(/,(?=[A-Za-z0-9_.\-/]+=)/)) {
    const at = part.indexOf("=");
    if (at > 0) out[part.slice(0, at)] = part.slice(at + 1);
  }
  return out;
}

/** "0.0.0.0:5432->5432/tcp, [::]:5432->5432/tcp, 1110/tcp" -> published pairs, once each. */
export function parsePorts(text: string): { host: number; container: number }[] {
  const seen = new Set<string>();
  const out: { host: number; container: number }[] = [];
  for (const m of text.matchAll(/(?:^|[\s,])(?:[^\s,]*:)?(\d+)->(\d+)\/\w+/g)) {
    const key = `${m[1]}:${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host: Number(m[1]), container: Number(m[2]) });
  }
  return out;
}

export function parseDockerPs(text: string): PsContainer[] {
  const out: PsContainer[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === "string" ? v : "");
      out.push({ name: str(r.Names).split(",")[0], image: str(r.Image), state: str(r.State), status: str(r.Status), ports: parsePorts(str(r.Ports)), labels: parseLabels(str(r.Labels)) });
    } catch {}
  }
  return out;
}

export function kindOf(image: string, service = ""): StackKind {
  const s = `${image} ${service}`.toLowerCase();
  if (/mailpit|mailhog|mailcatcher|maildev|inbucket/.test(s)) return "mail";
  if (/postgres|pgvector|postgis|timescale|supabase\/postgres|cockroach/.test(s)) return "postgres";
  if (/mysql|mariadb/.test(s)) return "mysql";
  if (/redis|valkey|keydb|dragonfly/.test(s)) return "redis";
  if (/mongo/.test(s)) return "mongo";
  if (/minio|seaweed|localstack|garage/.test(s)) return "storage";
  if (/rabbit|kafka|nats|redpanda/.test(s)) return "queue";
  if (/elastic|opensearch|meili|typesense|qdrant|weaviate/.test(s)) return "search";
  return "other";
}

/** Compose's own name rules: `name:` in the file, COMPOSE_PROJECT_NAME, else the folder name. */
export function composeProjectName(root: string, composeFiles: string[]): string {
  const read = (file: string): string => {
    try {
      return readFileSync(join(root, file), "utf8");
    } catch {
      return "";
    }
  };
  const clean = (n: string) => n.toLowerCase().replace(/[^a-z0-9_-]/g, "");
  for (const f of composeFiles) {
    const name = /^name:\s*["']?([\w.-]+)["']?\s*$/m.exec(read(f))?.[1];
    if (name) return clean(name);
  }
  const fromEnv = /^COMPOSE_PROJECT_NAME\s*=\s*["']?([\w.-]+)["']?/m.exec(read(".env"))?.[1];
  return clean(fromEnv ?? basename(root)) || "project";
}

/** host and port of a value that is a URL or host:port; null when it is neither. */
export function hostPort(value: string): { host: string; port: number } | null {
  const v = value.trim().replace(/^["']|["']$/g, "");
  if (!v) return null;
  try {
    if (v.includes("://")) {
      const u = new URL(v);
      const port = u.port ? Number(u.port) : (DEFAULT_PORT[u.protocol.replace(":", "")] ?? 0);
      return port ? { host: u.hostname.replace(/^\[|\]$/g, ""), port } : null;
    }
  } catch {
    return null;
  }
  const m = /^([\w.-]+):(\d{2,5})$/.exec(v);
  return m ? { host: m[1], port: Number(m[2]) } : null;
}

const LOCAL = /^(localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|::1|host\.docker\.internal|[\w-]+\.localhost)$/i;

/** Every local service URL of localEnv.env and the project's .env files: key, host and port. Values are never kept. */
export function readTargets(root: string, env: Record<string, string>, published: (port: number) => boolean): { key: string; host: string; port: number }[] {
  const values = new Map<string, string>();
  for (const file of ENV_FILES) {
    try {
      const text = readFileSync(join(root, file), "utf8");
      for (const line of text.split("\n")) {
        const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line.trim());
        if (m && !line.trim().startsWith("#")) values.set(m[1], m[2].replace(/\s+#.*$/, ""));
      }
    } catch {}
  }
  for (const [k, v] of Object.entries(env)) values.set(k, v);
  const found = new Map<string, { key: string; host: string; port: number }>();
  const add = (key: string, host: string, port: number, serviceKey: boolean) => {
    if (!LOCAL.test(host) || found.has(key)) return;
    if (serviceKey || published(port)) found.set(key, { key, host, port });
  };
  for (const [key, value] of values) {
    const hp = hostPort(value);
    if (hp) add(key, hp.host, hp.port, isServiceVar(key, value.replace(/^["']|["']$/g, "")) || EXTRA_KEY.test(key));
    else {
      // MAIL_SMTP_HOST=127.0.0.1 with MAIL_SMTP_PORT=1025.
      const pair = /^(.*)_HOST$/.exec(key);
      const port = pair ? Number(values.get(`${pair[1]}_PORT`)?.replace(/^["']|["']$/g, "")) : NaN;
      if (pair && port > 0) add(key, value.replace(/^["']|["']$/g, ""), port, isServiceVar(key, value) || EXTRA_KEY.test(key));
    }
  }
  return [...found.values()];
}

const SHORT: Partial<Record<StackKind, string>> = { postgres: "pg", mysql: "mysql", redis: "redis", mail: "mail", mongo: "mongo", storage: "storage", queue: "queue", search: "search" };

export interface StackInput {
  projectId: string;
  root: string;
  composeFiles: string[];
  env: Record<string, string>;
  adopted: string | null;
  dockerRunning: boolean;
  run: LocalEnvRunner;
  /** Containers outside compose that are this project's own (vibeboard's managed Postgres). */
  ownContainers?: readonly string[];
}

export async function resolveStack(input: StackInput): Promise<StackStatus> {
  const { root, composeFiles, adopted } = input;
  const mine = composeProjectName(root, composeFiles);
  let containers: PsContainer[] = [];
  let dockerUnresponsive: string | null = null;
  if (input.dockerRunning) {
    const ps = await input.run("docker", ["ps", "--all", "--format", "json"], { cwd: root, timeoutMs: 10_000 });
    if (ps.code === 0) containers = parseDockerPs(ps.stdout);
    else dockerUnresponsive = ps.timedOut ? "Docker is not answering (docker ps timed out)" : "Docker is not answering (docker ps failed)";
  }
  const running = (c: PsContainer) => c.state === "running";
  const publisher = (port: number) => containers.find((c) => running(c) && c.ports.some((p) => p.host === port));
  const projectOf = (c: PsContainer) => c.labels[PROJECT] ?? (input.ownContainers?.includes(c.name) ? mine : null);
  const toService = (c: PsContainer): StackService => ({
    service: c.labels[SERVICE] ?? c.name,
    container: c.name,
    image: c.image,
    kind: kindOf(c.image, c.labels[SERVICE]),
    state: c.state,
    health: /\((healthy|unhealthy|health: starting)\)/.exec(c.status)?.[1] ?? null,
    ports: c.ports,
    composeProject: projectOf(c),
    workingDir: c.labels[WORKDIR] ?? null,
  });

  const targets: StackTarget[] = readTargets(root, input.env, (port) => !!publisher(port)).map((t) => {
    const holder = publisher(t.port);
    const s = holder ? toService(holder) : null;
    return { key: t.key, host: t.host, port: t.port, container: s?.container ?? null, service: s?.service ?? null, kind: s?.kind ?? null, composeProject: s?.composeProject ?? null, workingDir: s?.workingDir ?? null };
  });
  const held = targets.filter((t) => t.container);
  const heldByOthers = held.filter((t) => t.composeProject !== mine);
  const ours = containers.filter((c) => projectOf(c) === mine);
  const oursUp = ours.some(running);

  let owner: StackStatus["owner"];
  if (held.some((t) => t.composeProject === mine)) owner = "this";
  else if (heldByOthers.length) owner = heldByOthers[0].composeProject ? "other-checkout" : "unmanaged";
  else owner = ours.length ? "this" : "none";

  const foreign = owner === "other-checkout" ? heldByOthers[0].composeProject : null;
  const stackProject = adopted ?? foreign ?? mine;
  let services = containers.filter((c) => projectOf(c) === stackProject).map(toService);
  if (owner === "unmanaged" && !adopted) services = heldByOthers.map((t) => containers.find((c) => c.name === t.container)!).filter(Boolean).map(toService);
  const stackDir = services.find((s) => s.workingDir)?.workingDir ?? null;

  const conflicts: StackConflict[] = adopted || !oursUp ? [] : heldByOthers.map((t) => ({ port: t.port, key: t.key, container: t.container!, composeProject: t.composeProject, workingDir: t.workingDir }));
  const up = services.filter((s) => s.state === "running").length;
  const total = services.length;
  const missing = targets.some((t) => !t.container);
  let tone: StackStatus["tone"] = "green";
  if (!total || !up) tone = "off";
  else if (up < total) tone = "amber";
  else if (conflicts.length || missing) tone = "red";

  const parts: string[] = [];
  const seen = new Set<StackKind>();
  const order = Object.keys(SHORT);
  for (const s of [...services].sort((x, y) => order.indexOf(x.kind) - order.indexOf(y.kind))) {
    const short = SHORT[s.kind];
    if (!short || seen.has(s.kind) || s.state !== "running") continue;
    seen.add(s.kind);
    const port = (s.kind === "postgres" || s.kind === "mysql") && s.ports[0] ? ` :${s.ports[0].host}` : "";
    parts.push(`${short}${port}`);
  }
  const line = !input.dockerRunning ? `${mine} · Docker is off` : dockerUnresponsive ? `${mine} · ${dockerUnresponsive}` : !total ? `${mine} · not running` : [mine, ...parts, `${up}/${total}`].join(" · ");

  const notes: string[] = [];
  for (const f of composeFiles) {
    try {
      const names = [...readFileSync(join(root, f), "utf8").matchAll(/^\s*container_name:\s*["']?([\w.-]+)/gm)].map((m) => m[1]);
      if (names.length) notes.push(`${f} pins container_name (${names.slice(0, 3).join(", ")}): two checkouts cannot both run this stack.`);
    } catch {}
  }
  return { projectId: input.projectId, ownProject: mine, owner, composeProject: stackProject, stackDir, adopted, dockerRunning: input.dockerRunning, dockerUnresponsive, services, targets, conflicts, up, total, tone, line, notes, fetchedAt: new Date().toISOString() };
}
