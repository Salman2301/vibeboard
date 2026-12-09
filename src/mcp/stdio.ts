// `vibeboard mcp`: the stdio MCP server agents spawn. A thin pipe to the daemon: each JSON-RPC
// line from stdin is POSTed to /mcp (with the bearer token, the agent's cwd and the session
// id); responses and streamed notifications go back to stdout one JSON message per line,
// and a GET /mcp stream relays server notifications. Nothing but JSON-RPC goes to stdout.
import { createInterface } from "node:readline";
import { sleep } from "../core/util.ts";
import { ensureDaemon } from "../cli/daemon.ts";
import { defaultHome, VERSION } from "../cli/paths.ts";
import { CWD_HEADER, ErrorCode, idKey, isRequest, negotiateProtocolVersion, notification, readSse, rpcError, rpcResult } from "./protocol.ts";
import type { JsonRpcId, JsonRpcMessage } from "./protocol.ts";

export const DAEMON_DOWN = "vibeboard daemon is not running: start it with `vibeboard serve`; do not take screenshots by hand";

export interface PipeEndpoint {
  origin: string;
  token: string;
}

export interface StdioPipeOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Sent to the daemon as the agent's working directory. */
  cwd?: string;
  /** Finds the daemon; with spawn, starts it when it is not running and waits for it. */
  connect?: (opts: { spawn: boolean }) => Promise<PipeEndpoint | null>;
  /** Diagnostics (stderr by default). */
  log?: (message: string) => void;
  /** How often a pipe that started without a daemon looks for it again. */
  retryMs?: number;
}

/** Placeholder listed while the daemon is down, so a call explains why instead of the agent improvising. */
const OFFLINE_TOOL = {
  name: "capture",
  description: `${DAEMON_DOWN}. Once it runs, this captures the app's screens with its e2e flows.`,
  inputSchema: { type: "object", properties: {} },
};

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** Loose on purpose: the daemon validates; the pipe only needs method and id. */
const isMessage = (value: unknown): value is JsonRpcMessage => isObject(value);

export function runStdioPipe(options: StdioPipeOptions = {}): Promise<void> {
  return new StdioPipe(options).run();
}

class StdioPipe {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  cwd: string;
  connect: (opts: { spawn: boolean }) => Promise<PipeEndpoint | null>;
  log: (message: string) => void;
  retryMs: number;

  endpoint: PipeEndpoint | null = null;
  sessionId: string | null = null;
  protocolVersion: string | null = null;
  initParams: Record<string, unknown> = {};
  ready: Promise<void> | null = null;
  /** Started without a daemon: answer locally until one shows up. */
  offline = false;
  lastLook = 0;
  reconnecting: Promise<boolean> | null = null;
  /** Replayed on a new session (daemon restart). */
  subscriptions = new Set<string>();
  logLevel: string | null = null;
  cancelled = new Set<string>();
  listening = false;
  getAbort: AbortController | null = null;
  pending = new Set<Promise<void>>();
  closed = false;
  seq = 0;

  constructor(options: StdioPipeOptions) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.cwd = options.cwd ?? process.cwd();
    const home = defaultHome();
    this.connect = options.connect ?? ((opts) => ensureDaemon(home, { spawn: opts.spawn, timeoutMs: 20_000, onStart: () => this.log("starting the vibeboard daemon") }));
    this.log = options.log ?? ((message) => process.stderr.write(`[vibeboard mcp] ${message}\n`));
    this.retryMs = options.retryMs ?? 5_000;
  }

  run(): Promise<void> {
    return new Promise((resolve) => {
      const lines = createInterface({ input: this.input, crlfDelay: Infinity });
      lines.on("line", (line) => {
        const task = this.onLine(line).catch((err: unknown) => this.log(`unexpected error: ${err instanceof Error ? err.stack : String(err)}`));
        this.pending.add(task);
        void task.finally(() => this.pending.delete(task));
      });
      lines.on("close", () => void this.shutdown().then(resolve));
      this.output.on("error", () => lines.close());
    });
  }

  send(message: unknown): void {
    if (this.output.writable) this.output.write(`${JSON.stringify(message)}\n`);
  }

  // ---------------------------------------------------------------- client messages

  async onLine(line: string): Promise<void> {
    const text = line.trim();
    if (!text) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return this.send(rpcError(null, ErrorCode.parse, "Parse error: each line must be one JSON-RPC message"));
    }
    const items = (Array.isArray(message) ? message : [message]).filter(isMessage);
    if (!Array.isArray(message) && items[0]?.method === "initialize" && isRequest(items[0])) return this.initialize(items[0]);
    if (!this.ready) {
      for (const item of items) if (isRequest(item)) this.send(rpcError(item.id as JsonRpcId, ErrorCode.invalidRequest, "Send initialize first"));
      return;
    }
    await this.ready;
    this.track(items);
    if (this.offline && !(await this.lookAgain())) return this.answerOffline(items);
    await this.forward(message, items, true);
  }

  initialize(message: JsonRpcMessage): Promise<void> {
    this.initParams = isObject(message.params) ? message.params : {};
    this.ready = (async () => {
      this.endpoint = await this.connect({ spawn: true }).catch((err: unknown) => {
        this.log(`cannot find the daemon: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
      if (this.endpoint) {
        const res = await this.post(message).catch(() => null);
        if (res && !res.ok) return this.answerHttpError([message], res);
        if (res) {
          this.sessionId = res.headers.get("mcp-session-id");
          for await (const reply of this.messages(res)) {
            if (reply.id === message.id && isObject(reply.result) && typeof reply.result.protocolVersion === "string") this.protocolVersion = reply.result.protocolVersion;
            this.send(reply);
          }
          if (this.sessionId) this.listen();
          return;
        }
      }
      this.log(DAEMON_DOWN);
      this.offline = true;
      this.lastLook = Date.now();
      this.send(rpcResult(message.id as JsonRpcId, this.offlineInitializeResult()));
    })();
    return this.ready;
  }

  /** Remember what a new session must replay, and which requests the client gave up on. */
  track(items: JsonRpcMessage[]): void {
    for (const item of items) {
      const params = isObject(item.params) ? item.params : {};
      if (item.method === "resources/subscribe" && typeof params.uri === "string") this.subscriptions.add(params.uri);
      else if (item.method === "resources/unsubscribe" && typeof params.uri === "string") this.subscriptions.delete(params.uri);
      else if (item.method === "logging/setLevel" && typeof params.level === "string") this.logLevel = params.level;
      else if (item.method === "notifications/cancelled" && (typeof params.requestId === "string" || typeof params.requestId === "number")) this.cancelled.add(idKey(params.requestId));
    }
  }

  // ---------------------------------------------------------------- talking to the daemon

  headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.endpoint?.token ?? ""}`,
      [CWD_HEADER]: encodeURIComponent(this.cwd),
      ...extra,
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (this.protocolVersion) headers["mcp-protocol-version"] = this.protocolVersion;
    return headers;
  }

  post(body: unknown): Promise<Response> {
    if (!this.endpoint) return Promise.reject(new Error("no daemon"));
    return fetch(`${this.endpoint.origin}/mcp`, {
      method: "POST",
      headers: this.headers({ "content-type": "application/json", accept: "application/json, text/event-stream" }),
      body: JSON.stringify(body),
    });
  }

  /** The JSON-RPC messages of a response, as they arrive (JSON body or SSE stream). */
  async *messages(res: Response): AsyncGenerator<JsonRpcMessage> {
    if (res.status === 202 || res.status === 204 || !res.body) {
      await res.body?.cancel();
      return;
    }
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      for await (const event of readSse(res.body)) {
        if (!event.data) continue;
        try {
          yield JSON.parse(event.data) as JsonRpcMessage;
        } catch {
          this.log(`ignoring a non-JSON event: ${event.data.slice(0, 200)}`);
        }
      }
      return;
    }
    const text = await res.text();
    if (!text) return;
    const body = JSON.parse(text) as JsonRpcMessage | JsonRpcMessage[];
    yield* Array.isArray(body) ? body : [body];
  }

  async forward(raw: unknown, items: JsonRpcMessage[], retry: boolean): Promise<void> {
    if (!this.sessionId && !(await this.reconnect(true))) return this.answerUnavailable(items);
    let res: Response;
    try {
      res = await this.post(raw);
    } catch {
      if (this.closed) return;
      if (retry && (await this.reconnect(true))) return this.forward(raw, items, false);
      return this.answerUnavailable(items);
    }
    if (res.status === 404 && retry) {
      // The daemon restarted (or dropped the session): start a new session and try once more.
      await res.body?.cancel();
      if (await this.reconnect(false)) return this.forward(raw, items, false);
      return this.answerUnavailable(items);
    }
    if (!res.ok) return this.answerHttpError(items, res);
    const answered = new Set<string>();
    try {
      for await (const reply of this.messages(res)) {
        if (reply.id !== undefined && reply.id !== null && reply.method === undefined) answered.add(idKey(reply.id));
        this.send(reply);
      }
    } catch (err) {
      this.log(`lost the daemon mid-response: ${err instanceof Error ? err.message : String(err)}`);
    }
    // A stream that ended without the result (daemon died) must still answer the client.
    const unanswered = items.filter((m) => isRequest(m) && !answered.has(idKey(m.id as JsonRpcId)) && !this.cancelled.has(idKey(m.id as JsonRpcId)));
    if (unanswered.length && !this.closed) this.answerUnavailable(unanswered);
  }

  /** Find the daemon again (it may have restarted on another port) and open a new session. */
  reconnect(spawn: boolean): Promise<boolean> {
    this.reconnecting ??= (async () => {
      try {
        const endpoint = await this.connect({ spawn }).catch(() => null);
        if (!endpoint) return false;
        this.endpoint = endpoint;
        return await this.reinitialize();
      } finally {
        this.reconnecting = null;
      }
    })();
    return this.reconnecting;
  }

  async reinitialize(): Promise<boolean> {
    this.sessionId = null;
    this.protocolVersion = null;
    const id = `vibeboard-pipe-${++this.seq}`;
    const res = await this.post({ jsonrpc: "2.0", id, method: "initialize", params: this.initParams }).catch(() => null);
    if (!res?.ok) return false;
    const sessionId = res.headers.get("mcp-session-id");
    let version: string | null = null;
    for await (const reply of this.messages(res)) if (reply.id === id && isObject(reply.result)) version = String(reply.result.protocolVersion ?? "");
    if (!sessionId || !version) return false;
    this.sessionId = sessionId;
    this.protocolVersion = version;
    await this.postQuietly(notification("notifications/initialized"));
    if (this.logLevel) await this.postQuietly({ jsonrpc: "2.0", id: `vibeboard-pipe-${++this.seq}`, method: "logging/setLevel", params: { level: this.logLevel } });
    for (const uri of this.subscriptions) await this.postQuietly({ jsonrpc: "2.0", id: `vibeboard-pipe-${++this.seq}`, method: "resources/subscribe", params: { uri } });
    const wasOffline = this.offline;
    this.offline = false;
    this.listen();
    if (wasOffline) {
      this.log("connected to the vibeboard daemon");
      for (const kind of ["tools", "resources", "prompts"]) this.send(notification(`notifications/${kind}/list_changed`));
    }
    return true;
  }

  async postQuietly(body: unknown): Promise<void> {
    const res = await this.post(body).catch(() => null);
    await res?.body?.cancel().catch(() => {});
  }

  /** Offline: look for a daemon someone started since, at most every retryMs. */
  async lookAgain(): Promise<boolean> {
    if (Date.now() - this.lastLook < this.retryMs) return false;
    this.lastLook = Date.now();
    return this.reconnect(false);
  }

  // ---------------------------------------------------------------- server notifications (GET /mcp)

  listen(): void {
    this.getAbort?.abort();
    if (this.listening) return;
    this.listening = true;
    void this.listenLoop().finally(() => (this.listening = false));
  }

  async listenLoop(): Promise<void> {
    let failures = 0;
    while (!this.closed && this.endpoint && this.sessionId) {
      const controller = new AbortController();
      this.getAbort = controller;
      let lost = false;
      try {
        const res = await fetch(`${this.endpoint.origin}/mcp`, { method: "GET", headers: this.headers({ accept: "text/event-stream" }), signal: controller.signal });
        if (res.status === 405) return void (await res.body?.cancel());
        if (res.ok && res.body) {
          failures = 0;
          for await (const message of this.messages(res)) this.send(message);
        } else {
          await res.body?.cancel();
          lost = true;
        }
      } catch {
        lost = !controller.signal.aborted;
      }
      if (this.closed) return;
      if (!lost) {
        if (!controller.signal.aborted) await sleep(500);
        continue;
      }
      failures += 1;
      await sleep(Math.min(500 * 2 ** failures, 30_000));
      if (!this.closed) await this.reconnect(false);
    }
  }

  // ---------------------------------------------------------------- local answers

  offlineInitializeResult(): Record<string, unknown> {
    return {
      protocolVersion: negotiateProtocolVersion(this.initParams.protocolVersion),
      capabilities: { tools: { listChanged: true }, resources: { subscribe: true, listChanged: true }, prompts: { listChanged: true }, logging: {} },
      serverInfo: { name: "vibeboard", version: VERSION },
      instructions: DAEMON_DOWN,
    };
  }

  answerOffline(items: JsonRpcMessage[]): void {
    for (const item of items) {
      if (!isRequest(item)) continue;
      const id = item.id as JsonRpcId;
      switch (item.method) {
        case "ping":
        case "logging/setLevel":
        case "resources/subscribe":
        case "resources/unsubscribe":
          this.send(rpcResult(id, {}));
          break;
        case "tools/list":
          this.send(rpcResult(id, { tools: [OFFLINE_TOOL] }));
          break;
        case "resources/list":
          this.send(rpcResult(id, { resources: [] }));
          break;
        case "resources/templates/list":
          this.send(rpcResult(id, { resourceTemplates: [] }));
          break;
        case "prompts/list":
          this.send(rpcResult(id, { prompts: [] }));
          break;
        default:
          this.answerUnavailable([item]);
      }
    }
  }

  /** Tool calls fail as tool results (the model reads them); other requests as JSON-RPC errors. */
  answerUnavailable(items: JsonRpcMessage[]): void {
    for (const item of items) {
      if (!isRequest(item)) continue;
      const id = item.id as JsonRpcId;
      if (item.method === "tools/call") this.send(rpcResult(id, { content: [{ type: "text", text: DAEMON_DOWN }], isError: true }));
      else this.send(rpcError(id, ErrorCode.internal, DAEMON_DOWN));
    }
  }

  async answerHttpError(items: JsonRpcMessage[], res: Response): Promise<void> {
    const text = await res.text().catch(() => "");
    let detail = text.slice(0, 300);
    try {
      const body = JSON.parse(text) as { error?: { message?: string } | string };
      detail = typeof body.error === "string" ? body.error : (body.error?.message ?? detail);
    } catch {}
    const message = `vibeboard daemon answered HTTP ${res.status}${detail ? `: ${detail}` : ""}`;
    this.log(message);
    for (const item of items) if (isRequest(item)) this.send(rpcError(item.id as JsonRpcId, ErrorCode.internal, message));
  }

  // ---------------------------------------------------------------- shutdown

  async shutdown(): Promise<void> {
    // Let answers already on their way reach the client (one-shot pipes), but not forever.
    await Promise.race([Promise.allSettled([...this.pending]), sleep(5_000)]);
    this.closed = true;
    this.getAbort?.abort();
    if (this.endpoint && this.sessionId) {
      await fetch(`${this.endpoint.origin}/mcp`, { method: "DELETE", headers: this.headers(), signal: AbortSignal.timeout(1_000) }).catch(() => {});
    }
  }
}
