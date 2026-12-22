// Public tunnels to the daemon: zrok (reserved or public share), a Cloudflare quick tunnel, or
// Tailscale Funnel. Each runs as a child process in its own group; the public URL is read from its
// output. Only the daemon's own port is ever exposed.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TunnelProvider } from "../shared/types.ts";
import { execCommand, findExecutable, type Exec } from "../platform/exec.ts";

export type ActiveProvider = Exclude<TunnelProvider, "none">;
export const TUNNEL_PROVIDERS: readonly ActiveProvider[] = ["zrok", "cloudflared", "tailscale"];

export interface TunnelProcess {
  pid?: number;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
}

export interface TunnelDeps {
  spawn(cmd: string, args: string[]): TunnelProcess;
  exec: Exec;
  which(binary: string, extra: string[]): string | null;
  /** process.kill; a negative pid signals the whole group. */
  kill(pid: number, signal: NodeJS.Signals): void;
  startTimeoutMs: number;
  /** A reserved zrok share that printed no URL yet but is running: look the URL up after this long. */
  urlFallbackMs: number;
  stopTimeoutMs: number;
}

export const defaultTunnelDeps = (): TunnelDeps => ({
  spawn: (cmd, args) => spawn(cmd, args, { detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }),
  exec: execCommand,
  which: (binary, extra) => findExecutable(binary, extra),
  kill: (pid, signal) => process.kill(pid, signal),
  startTimeoutMs: 45_000,
  urlFallbackMs: 10_000,
  stopTimeoutMs: 5_000,
});

export interface TunnelOptions {
  port: number;
  zrokShareName: string | null;
}

export interface TunnelSnapshot {
  provider: ActiveProvider | null;
  state: "off" | "starting" | "up" | "failed";
  publicUrl: string | null;
  error: string | null;
  pid: number | null;
}

interface ProviderSpec {
  binary: string;
  extraPaths: string[];
  /** Optional flags are dropped on a retry when the installed version does not know them. */
  args(opts: TunnelOptions): { args: string[]; optional: string[] };
  parseUrl(output: string, opts: TunnelOptions): string | null;
  /** The command configures a background service and exits (tailscale --bg) instead of staying up. */
  exitsWhenUp: boolean;
  stopArgs?(opts: TunnelOptions): string[];
}

const home = homedir();

export const PROVIDERS: Record<ActiveProvider, ProviderSpec> = {
  zrok: {
    binary: "zrok",
    extraPaths: ["/Applications/zrok", "/opt/homebrew/bin/zrok", "/usr/local/bin/zrok", join(home, "bin/zrok"), join(home, ".local/bin/zrok")],
    args: ({ port, zrokShareName }) => ({
      // --force-local keeps the share in this process (not a zrok agent), so stopping it ends the share.
      args: zrokShareName ? ["share", "reserved", zrokShareName, "--headless", "--force-local"] : ["share", "public", `http://127.0.0.1:${port}`, "--headless", "--force-local"],
      optional: ["--force-local"],
    }),
    parseUrl: (output, opts) => parseZrokUrl(output, opts.zrokShareName),
    exitsWhenUp: false,
  },
  cloudflared: {
    binary: "cloudflared",
    extraPaths: ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared"],
    args: ({ port }) => ({ args: ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], optional: ["--no-autoupdate"] }),
    parseUrl: (output) => parseCloudflaredUrl(output),
    exitsWhenUp: false,
  },
  tailscale: {
    binary: "tailscale",
    extraPaths: ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"],
    args: ({ port }) => ({ args: ["funnel", "--bg", "--yes", String(port)], optional: ["--yes"] }),
    parseUrl: (output) => parseTailscaleUrl(output),
    exitsWhenUp: true,
    stopArgs: () => ["funnel", "--https=443", "off"],
  },
};

const UNKNOWN_FLAG = /unknown flag|flag provided but not defined|unknown shorthand flag/i;
const OUTPUT_LINES_KEPT = 60;

// ------------------------------------------------------------------ URL parsing

/** https://<words>.trycloudflare.com from cloudflared's banner (never its API host). */
export function parseCloudflaredUrl(output: string): string | null {
  for (const match of output.matchAll(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com\b/gi)) {
    if (match[1].toLowerCase() !== "api") return match[0].toLowerCase();
  }
  return null;
}

/** https://<machine>.<tailnet>.ts.net from `tailscale funnel --bg` output. */
export function parseTailscaleUrl(output: string): string | null {
  const match = /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net(?::\d+)?/i.exec(output);
  return match ? match[0].replace(/:443$/, "") : null;
}

const NOT_A_SHARE_HOST = /^(api(-v\d+)?\.|docs\.|www\.)|^(zrok\.io|github\.com|openziti\.io|netfoundry\.io)$/i;

/** The share's frontend URL from zrok's output: prefers <shareName>.*, skips API and docs hosts. */
export function parseZrokUrl(output: string, shareName: string | null): string | null {
  const candidates: URL[] = [];
  for (const match of output.matchAll(/https:\/\/[^\s"'<>\\|`]+/g)) {
    const raw = match[0].replace(/[.,;:)\]}]+$/, "");
    try {
      const url = new URL(raw);
      if (NOT_A_SHARE_HOST.test(url.hostname) || url.hostname.split(".").length < 3) continue;
      candidates.push(url);
    } catch {}
  }
  const named = shareName ? candidates.find((u) => u.hostname.toLowerCase().startsWith(`${shareName.toLowerCase()}.`)) : undefined;
  const chosen = named ?? candidates[0];
  return chosen ? chosen.origin : null;
}

/** The funnel URL proxying to `port` from `tailscale funnel status --json`. */
export function parseTailscaleStatus(json: string, port: number): string | null {
  let status: { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>; AllowFunnel?: Record<string, boolean> };
  try {
    status = JSON.parse(json);
  } catch {
    return null;
  }
  for (const [hostPort, web] of Object.entries(status.Web ?? {})) {
    if (!status.AllowFunnel?.[hostPort]) continue;
    const proxies = Object.values(web.Handlers ?? {}).map((h) => h.Proxy ?? "");
    if (!proxies.some((proxy) => isLocalTarget(proxy, port))) continue;
    const [host, httpsPort] = hostPort.split(":");
    return `https://${host}${httpsPort && httpsPort !== "443" ? `:${httpsPort}` : ""}`;
  }
  return null;
}

function isLocalTarget(target: string, port: number): boolean {
  if (target === String(port)) return true;
  try {
    const url = new URL(target.includes("://") ? target : `http://${target}`);
    return Number(url.port) === port && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

/** A reserved share's frontend endpoint from `zrok overview` JSON. */
export function zrokFrontendFromOverview(json: string, shareName: string): string | null {
  for (const share of zrokShares(json)) {
    if (share.shareToken === shareName && typeof share.frontendEndpoint === "string") return share.frontendEndpoint;
  }
  return null;
}

/** A reserved public zrok share whose backend is this daemon's port (safe to adopt as the default). */
export function reservedShareForPort(json: string, port: number): string | null {
  for (const share of zrokShares(json)) {
    if (!share.reserved || share.shareMode !== "public" || typeof share.shareToken !== "string") continue;
    if (isLocalTarget(String(share.backendProxyEndpoint ?? ""), port)) return share.shareToken;
  }
  return null;
}

interface ZrokShare {
  shareToken?: unknown;
  shareMode?: unknown;
  reserved?: unknown;
  frontendEndpoint?: unknown;
  backendProxyEndpoint?: unknown;
}

function zrokShares(json: string): ZrokShare[] {
  try {
    const overview = JSON.parse(json) as { environments?: { shares?: ZrokShare[] }[] };
    return (overview.environments ?? []).flatMap((env) => (Array.isArray(env?.shares) ? env.shares : []));
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------ the process

/** off → starting → up | failed; stop() always returns to off. */
export class TunnelManager {
  #deps: TunnelDeps;
  #onChange: (snapshot: TunnelSnapshot) => void;
  #state: TunnelSnapshot = { provider: null, state: "off", publicUrl: null, error: null, pid: null };
  #child: TunnelProcess | null = null;
  #childExited: Promise<void> = Promise.resolve();
  #output: string[] = [];
  #generation = 0;
  #pending: Promise<TunnelSnapshot> | null = null;
  #settlePending: (() => void) | null = null;
  #timers: ReturnType<typeof setTimeout>[] = [];

  constructor(deps: Partial<TunnelDeps> = {}, onChange: (snapshot: TunnelSnapshot) => void = () => {}) {
    this.#deps = { ...defaultTunnelDeps(), ...deps };
    this.#onChange = onChange;
  }

  snapshot(): TunnelSnapshot {
    return { ...this.#state };
  }

  available(): ActiveProvider[] {
    return TUNNEL_PROVIDERS.filter((p) => this.binary(p) !== null);
  }

  binary(provider: ActiveProvider): string | null {
    const spec = PROVIDERS[provider];
    return this.#deps.which(spec.binary, spec.extraPaths);
  }

  /** Resolves once the tunnel is up or has failed. */
  start(provider: ActiveProvider, opts: TunnelOptions): Promise<TunnelSnapshot> {
    if (this.#state.provider === provider && this.#state.state === "up") return Promise.resolve(this.snapshot());
    if (this.#pending && this.#state.provider === provider) return this.#pending;
    const run = async () => {
      if (this.#state.state !== "off" && this.#state.state !== "failed") await this.stop();
      return this.#launch(provider, opts, true);
    };
    const pending = run().finally(() => {
      if (this.#pending === pending) this.#pending = null;
    });
    this.#pending = pending;
    return pending;
  }

  async stop(): Promise<TunnelSnapshot> {
    const provider = this.#state.provider;
    const child = this.#child;
    const exited = this.#childExited;
    this.#generation += 1;
    this.#clearTimers();
    if (child?.pid) {
      this.#signalGroup(child.pid, "SIGTERM");
      const done = await Promise.race([exited.then(() => true), sleep(this.#deps.stopTimeoutMs).then(() => false)]);
      if (!done) this.#signalGroup(child.pid, "SIGKILL");
    }
    this.#child = null;
    const stopArgs = provider ? PROVIDERS[provider].stopArgs : undefined;
    const bin = provider ? this.binary(provider) : null;
    if (stopArgs && bin && this.#state.state !== "off") await this.#deps.exec(bin, stopArgs({ port: 0, zrokShareName: null }), { timeoutMs: 15_000 });
    this.#set({ provider: null, state: "off", publicUrl: null, error: null, pid: null });
    this.#settlePending?.();
    return this.snapshot();
  }

  /** Kill a tunnel left over by an earlier daemon (it would expose this one). */
  async cleanupStale(record: { provider: ActiveProvider; pid: number | null }): Promise<void> {
    const spec = PROVIDERS[record.provider];
    if (record.pid) {
      const ps = await this.#deps.exec("ps", ["-o", "command=", "-p", String(record.pid)], { timeoutMs: 5000 });
      if (ps.code === 0 && ps.stdout.includes(spec.binary)) this.#signalGroup(record.pid, "SIGTERM");
    }
    const bin = this.binary(record.provider);
    if (spec.stopArgs && bin) await this.#deps.exec(bin, spec.stopArgs({ port: 0, zrokShareName: null }), { timeoutMs: 15_000 });
  }

  #launch(provider: ActiveProvider, opts: TunnelOptions, withOptional: boolean): Promise<TunnelSnapshot> {
    const spec = PROVIDERS[provider];
    const bin = this.binary(provider);
    if (!bin) {
      this.#set({ provider, state: "failed", publicUrl: null, error: `${spec.binary} is not installed (not found on PATH).`, pid: null });
      return Promise.resolve(this.snapshot());
    }
    const gen = ++this.#generation;
    const { args: allArgs, optional } = spec.args(opts);
    const args = withOptional ? allArgs : allArgs.filter((a) => !optional.includes(a));
    this.#output = [];

    return new Promise<TunnelSnapshot>((resolve) => {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        this.#settlePending = null;
        this.#clearTimers();
        resolve(this.snapshot());
      };
      this.#settlePending = settle;
      const current = () => gen === this.#generation;
      const fail = (error: string) => {
        this.#set({ provider, state: "failed", publicUrl: null, error, pid: null });
        settle();
      };
      const up = (publicUrl: string) => {
        this.#set({ provider, state: "up", publicUrl, error: null, pid: spec.exitsWhenUp ? null : (this.#child?.pid ?? null) });
        settle();
      };

      let child: TunnelProcess;
      try {
        child = this.#deps.spawn(bin, args);
      } catch (err) {
        return fail(`Could not start ${spec.binary}: ${(err as Error).message}`);
      }
      this.#child = child;
      this.#childExited = new Promise<void>((done) => {
        child.on("exit", () => done());
        child.on("error", () => done());
      });
      this.#set({ provider, state: "starting", publicUrl: null, error: null, pid: child.pid ?? null });

      const onData = (chunk: Buffer | string) => {
        if (!current()) return;
        this.#append(String(chunk));
        if (this.#state.state !== "starting" || spec.exitsWhenUp) return;
        const url = spec.parseUrl(this.#output.join("\n"), opts);
        if (url) up(url);
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);

      child.on("error", (err) => {
        if (!current()) return;
        this.#child = null;
        fail(`Could not start ${spec.binary}: ${err.message}`);
      });

      child.on("exit", (code, signal) => {
        if (!current()) return;
        this.#child = null;
        const text = this.#output.join("\n");
        if (spec.exitsWhenUp && code === 0 && this.#state.state === "starting") {
          const url = spec.parseUrl(text, opts);
          if (url) return up(url);
          void this.#lookupTailscaleUrl(bin, opts.port).then((found) => {
            if (!current()) return;
            if (found) up(found);
            else fail(`${spec.binary} finished but reported no public URL.\n${this.#tail()}`);
          });
          return;
        }
        if (this.#state.state === "starting" && withOptional && optional.length && UNKNOWN_FLAG.test(text)) {
          settled = true;
          this.#settlePending = null;
          this.#clearTimers();
          void this.#launch(provider, opts, false).then(resolve);
          return;
        }
        const how = signal ? `was killed (${signal})` : `exited with code ${code}`;
        const was = this.#state.state === "up" ? "stopped unexpectedly: it" : "";
        fail(`${spec.binary} ${was ? `${was} ` : ""}${how}.${this.#tail() ? `\n${this.#tail()}` : ""}`);
      });

      this.#timers.push(
        setTimeout(() => {
          if (!current() || this.#state.state !== "starting") return;
          if (child.pid) this.#signalGroup(child.pid, "SIGTERM");
          this.#generation += 1;
          this.#child = null;
          fail(`Timed out waiting for ${spec.binary} to report its public URL.${this.#tail() ? `\n${this.#tail()}` : ""}`);
        }, this.#deps.startTimeoutMs),
      );
      if (provider === "zrok" && opts.zrokShareName) {
        const name = opts.zrokShareName;
        this.#timers.push(
          setTimeout(() => {
            if (!current() || this.#state.state !== "starting") return;
            void this.#lookupZrokUrl(name).then((url) => {
              if (current() && this.#state.state === "starting") up(url);
            });
          }, this.#deps.urlFallbackMs),
        );
      }
    });
  }

  /** `zrok overview` JSON (shares and environments), or null when zrok is missing or not enabled. */
  async zrokOverview(): Promise<string | null> {
    const bin = this.binary("zrok");
    if (!bin) return null;
    const overview = await this.#deps.exec(bin, ["overview"], { timeoutMs: 15_000 });
    return overview.code === 0 ? overview.stdout : null;
  }

  async #lookupZrokUrl(name: string): Promise<string> {
    const overview = await this.zrokOverview();
    return (overview && zrokFrontendFromOverview(overview, name)) || `https://${name}.share.zrok.io`;
  }

  async #lookupTailscaleUrl(bin: string, port: number): Promise<string | null> {
    const status = await this.#deps.exec(bin, ["funnel", "status", "--json"], { timeoutMs: 10_000 });
    return status.code === 0 ? parseTailscaleStatus(status.stdout, port) : null;
  }

  #append(text: string): void {
    for (const line of text.split(/\r?\n/)) if (line.trim()) this.#output.push(line);
    if (this.#output.length > OUTPUT_LINES_KEPT) this.#output.splice(0, this.#output.length - OUTPUT_LINES_KEPT);
  }

  #tail(): string {
    return this.#output.slice(-6).join("\n");
  }

  #signalGroup(pid: number, signal: NodeJS.Signals): void {
    try {
      this.#deps.kill(-pid, signal);
    } catch {
      try {
        this.#deps.kill(pid, signal);
      } catch {}
    }
  }

  #clearTimers(): void {
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
  }

  #set(next: TunnelSnapshot): void {
    this.#state = next;
    this.#onChange(this.snapshot());
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
