// Registers `vibeboard mcp` with agent clients at user scope with absolute paths, so every T3
// worktree and every provider gets the tools without committed config files. Every file is
// merged, never replaced: other keys, tables, comments and formatting survive.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BIN_PATH } from "../cli/paths.ts";
import { exec as execCommand, which } from "../cli/which.ts";
import type { Exec } from "../cli/which.ts";

export type McpClient = "claude-code" | "codex" | "claude-desktop";
export const MCP_CLIENTS: readonly McpClient[] = ["claude-code", "codex", "claude-desktop"];
export const SERVER_NAME = "vibeboard";
/** Lets approval runtime modes run vibeboard tools without stalling on a permission prompt. */
export const ALLOW_RULE = "mcp__vibeboard__*";

export interface InstallStatus {
  client: McpClient;
  path: string;
  present: boolean;
}

export interface InstallEnv {
  homeDir: string;
  /** The node binary and its arguments: [<abs bin/vibeboard.mjs>, "mcp"]. */
  command: string;
  args: string[];
  platform: NodeJS.Platform;
  /** Runs the claude CLI. */
  exec: Exec;
  /** Prefer `claude mcp add` (only when targeting the real home: the CLI always writes there). */
  useClaudeCli: boolean;
  /** $CLAUDE_CONFIG_DIR when set; else ~/.claude.json and ~/.claude/. */
  claudeConfigDir: string | null;
  /** $CODEX_HOME, else ~/.codex. */
  codexHome: string;
  /** Searches PATH for a client's CLI (detection only). */
  which: (command: string) => string | null;
}

export function isMcpClient(value: unknown): value is McpClient {
  return typeof value === "string" && (MCP_CLIENTS as readonly string[]).includes(value);
}

export function installEnv(overrides: Partial<InstallEnv> = {}): InstallEnv {
  const homeDir = overrides.homeDir ?? homedir();
  const realHome = homeDir === homedir();
  return {
    homeDir,
    command: overrides.command ?? stableNodePath(),
    args: overrides.args ?? [BIN_PATH, "mcp"],
    platform: overrides.platform ?? process.platform,
    exec: overrides.exec ?? execCommand,
    useClaudeCli: overrides.useClaudeCli ?? realHome,
    claudeConfigDir: overrides.claudeConfigDir !== undefined ? overrides.claudeConfigDir : realHome ? (process.env.CLAUDE_CONFIG_DIR ?? null) : null,
    codexHome: overrides.codexHome ?? (realHome && process.env.CODEX_HOME ? process.env.CODEX_HOME : join(homeDir, ".codex")),
    which: overrides.which ?? ((command) => which(command)),
  };
}

/**
 * process.execPath often names a versioned install (Cellar/node/26.1.0, nvm). Prefer a
 * stable symlink on PATH that points at the same binary, so a Node upgrade keeps working.
 */
export function stableNodePath(): string {
  const real = safeRealpath(process.execPath);
  const candidates = [which("node"), "/opt/homebrew/bin/node", "/usr/local/bin/node"];
  for (const candidate of candidates) if (candidate && existsSync(candidate) && safeRealpath(candidate) === real) return candidate;
  return process.execPath;
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// ------------------------------------------------------------------ paths

export function claudeJsonPath(env: InstallEnv): string {
  return env.claudeConfigDir ? join(env.claudeConfigDir, ".claude.json") : join(env.homeDir, ".claude.json");
}

export function claudeSettingsPath(env: InstallEnv): string {
  return join(env.claudeConfigDir ?? join(env.homeDir, ".claude"), "settings.json");
}

function desktopConfigDir(env: InstallEnv): string {
  if (env.platform === "darwin") return join(env.homeDir, "Library", "Application Support", "Claude");
  if (env.platform === "win32") return join(process.env.APPDATA ?? join(env.homeDir, "AppData", "Roaming"), "Claude");
  return join(env.homeDir, ".config", "Claude");
}

export function configPath(client: McpClient, env: InstallEnv): string {
  if (client === "claude-code") return claudeJsonPath(env);
  if (client === "codex") return join(env.codexHome, "config.toml");
  return join(desktopConfigDir(env), "claude_desktop_config.json");
}

/** Whether the client seems to be installed on this machine (used by `install all`). */
export function clientDetected(client: McpClient, env: InstallEnv): boolean {
  if (client === "claude-code") return existsSync(claudeJsonPath(env)) || existsSync(dirname(claudeSettingsPath(env))) || !!env.which("claude");
  if (client === "codex") return existsSync(env.codexHome) || !!env.which("codex");
  return existsSync(desktopConfigDir(env));
}

// ------------------------------------------------------------------ JSON files

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

interface JsonFile {
  path: string;
  data: Record<string, unknown>;
  indent: string;
}

function readJsonFile(path: string): JsonFile {
  if (!existsSync(path)) return { path, data: {}, indent: "  " };
  const text = readFileSync(path, "utf8");
  if (!text.trim()) return { path, data: {}, indent: "  " };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON; fix it, then run \`vibeboard mcp install\` again`);
  }
  if (!isObject(data)) throw new Error(`${path} does not hold a JSON object; fix it, then run \`vibeboard mcp install\` again`);
  return { path, data, indent: /^[ \t]+(?=")/m.exec(text)?.[0] ?? "  " };
}

/** Replace the file atomically, keeping its mode and writing through a symlink (dotfile managers). */
function writeAtomic(path: string, text: string): void {
  const target = existsSync(path) ? realpathSync(path) : path;
  mkdirSync(dirname(target), { recursive: true });
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
  const tmp = `${target}.vibeboard-${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, target);
}

function writeJsonFile(file: JsonFile): void {
  writeAtomic(file.path, `${JSON.stringify(file.data, null, file.indent)}\n`);
}

function serverEntry(file: JsonFile): Record<string, unknown> | null {
  const servers = file.data.mcpServers;
  return isObject(servers) && isObject(servers[SERVER_NAME]) ? (servers[SERVER_NAME] as Record<string, unknown>) : null;
}

function entryMatches(entry: Record<string, unknown> | null, env: InstallEnv): boolean {
  return !!entry && Array.isArray(entry.args) && entry.args.includes(env.args[0]);
}

function setServerEntry(path: string, entry: Record<string, unknown>): void {
  const file = readJsonFile(path);
  const servers = isObject(file.data.mcpServers) ? file.data.mcpServers : {};
  servers[SERVER_NAME] = entry;
  file.data.mcpServers = servers;
  writeJsonFile(file);
}

/** Adds ALLOW_RULE to permissions.allow in Claude Code's user settings. */
export function allowTools(env: InstallEnv): string {
  const path = claudeSettingsPath(env);
  const file = readJsonFile(path);
  const permissions = isObject(file.data.permissions) ? file.data.permissions : {};
  const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
  if (!allow.includes(ALLOW_RULE)) {
    permissions.allow = [...allow, ALLOW_RULE];
    file.data.permissions = permissions;
    writeJsonFile(file);
  }
  return path;
}

// ------------------------------------------------------------------ codex TOML

const tomlString = (value: string): string => JSON.stringify(value);
const TABLE_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:vibeboard|"vibeboard"|'vibeboard')\s*\]\s*(?:#.*)?$/;
const PARENT_HEADER = /^\s*\[\s*mcp_servers\s*\]\s*(?:#.*)?$/;
const ANY_HEADER = /^\s*\[/;
const INLINE_ENTRY = /^\s*(?:vibeboard|"vibeboard"|'vibeboard')\s*=/;

export interface CodexEntry {
  command: string;
  args: string[];
}

// The pipe may start the daemon (up to 20 s); captures report progress but can run long.
const CODEX_TIMEOUTS: [string, number][] = [
  ["startup_timeout_sec", 30],
  ["tool_timeout_sec", 600],
];

function codexTableLines(entry: CodexEntry): string[] {
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(", ")}]`,
    ...CODEX_TIMEOUTS.map(([key, value]) => `${key} = ${value}`),
  ];
}

function codexInlineLine(entry: CodexEntry): string {
  const fields = [`command = ${tomlString(entry.command)}`, `args = [${entry.args.map(tomlString).join(", ")}]`, ...CODEX_TIMEOUTS.map(([k, v]) => `${k} = ${v}`)];
  return `${SERVER_NAME} = { ${fields.join(", ")} }`;
}

/**
 * Puts vibeboard into config.toml text: replaces the [mcp_servers.vibeboard] table's own lines
 * (sub-tables such as [mcp_servers.vibeboard.env] stay), or an inline `vibeboard = {…}` entry under
 * [mcp_servers], or appends the table. Everything else is kept byte for byte.
 */
export function upsertCodexTable(text: string, entry: CodexEntry): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.length ? text.split(/\r?\n/) : [];
  const start = lines.findIndex((line) => TABLE_HEADER.test(line));
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !ANY_HEADER.test(lines[end])) end++;
    // Blank lines and comments just above the next header belong to that header.
    while (end > start + 1 && /^\s*(#.*)?$/.test(lines[end - 1])) end--;
    lines.splice(start, end - start, ...codexTableLines(entry));
    return lines.join(eol);
  }
  const parent = lines.findIndex((line) => PARENT_HEADER.test(line));
  for (let i = parent + 1; parent >= 0 && i < lines.length && !ANY_HEADER.test(lines[i]); i++) {
    if (!INLINE_ENTRY.test(lines[i])) continue;
    lines[i] = codexInlineLine(entry);
    return lines.join(eol);
  }
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  const head = lines.length ? `${lines.join(eol)}${eol}${eol}` : "";
  return `${head}${codexTableLines(entry).join(eol)}${eol}`;
}

function codexTableText(text: string): string | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => TABLE_HEADER.test(line));
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !ANY_HEADER.test(lines[end])) end++;
    return lines.slice(start, end).join("\n");
  }
  const parent = lines.findIndex((line) => PARENT_HEADER.test(line));
  if (parent < 0) return null;
  for (let i = parent + 1; i < lines.length && !ANY_HEADER.test(lines[i]); i++) if (INLINE_ENTRY.test(lines[i])) return lines[i];
  return null;
}

// ------------------------------------------------------------------ status and install

export function mcpStatus(client: McpClient, env: InstallEnv): InstallStatus {
  const path = configPath(client, env);
  let present = false;
  try {
    if (client === "codex") present = existsSync(path) && (codexTableText(readFileSync(path, "utf8"))?.includes(tomlString(env.args[0])) ?? false);
    else present = entryMatches(serverEntry(readJsonFile(path)), env);
  } catch {
    present = false;
  }
  return { client, path, present };
}

export function mcpStatusAll(env: InstallEnv): InstallStatus[] {
  return MCP_CLIENTS.map((client) => mcpStatus(client, env));
}

async function installClaudeCode(env: InstallEnv): Promise<void> {
  const path = claudeJsonPath(env);
  const entry = serverEntry(readJsonFile(path));
  if (!entryMatches(entry, env)) {
    // `claude mcp get` would health-check (spawn) the server, so the file tells us what is there.
    const viaCli = env.useClaudeCli && (await addWithClaudeCli(env, !!entry));
    if (!viaCli) setServerEntry(path, { type: "stdio", command: env.command, args: env.args, env: {} });
  }
  allowTools(env);
}

/** False when the claude CLI is not installed (the caller writes the file instead). */
async function addWithClaudeCli(env: InstallEnv, replace: boolean): Promise<boolean> {
  if (replace) await env.exec("claude", ["mcp", "remove", "-s", "user", SERVER_NAME]);
  const res = await env.exec("claude", ["mcp", "add", "-s", "user", SERVER_NAME, "--", env.command, ...env.args]);
  if (res.code === 127) return false;
  if (res.code !== 0) throw new Error(`claude mcp add failed: ${(res.stderr || res.stdout).trim()}`);
  return true;
}

function installCodex(env: InstallEnv): void {
  const path = configPath("codex", env);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const next = upsertCodexTable(text, { command: env.command, args: env.args });
  if (next !== text) writeAtomic(path, next);
}

function installClaudeDesktop(env: InstallEnv): void {
  const path = configPath("claude-desktop", env);
  if (!entryMatches(serverEntry(readJsonFile(path)), env)) setServerEntry(path, { command: env.command, args: env.args });
}

/** Idempotent: re-running changes nothing when the entry already points at this vibeboard. */
export async function installMcp(client: McpClient, env: InstallEnv): Promise<InstallStatus> {
  if (client === "claude-code") await installClaudeCode(env);
  else if (client === "codex") installCodex(env);
  else installClaudeDesktop(env);
  const status = mcpStatus(client, env);
  if (!status.present) throw new Error(`Could not register vibeboard in ${status.path}`);
  return status;
}
