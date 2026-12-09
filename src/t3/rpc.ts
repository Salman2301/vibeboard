// One WebSocket to T3 speaking Effect RPC's JSON framing:
//   → {_tag:"Request", id, tag, payload, headers:[]}   ← {_tag:"Exit", requestId, exit}
//   ← {_tag:"Chunk", requestId, values}               → {_tag:"Ack", requestId}   (after EVERY chunk)
//   → {_tag:"Interrupt", requestId} cancels a stream;  Ping ↔ Pong keep the socket honest.
// T3's server waits for the Ack before writing the next chunk, so a missing Ack silently stalls a stream.
// The client reconnects forever with backoff; onOpen runs after every (re)connect to resubscribe.
import type { Logger } from "../core/context.ts";
import { errorFromCause, messageOf, T3Error } from "./errors.ts";
import type { RpcClientMessage, RpcServerMessage } from "./wire.ts";

export interface RpcState {
  connected: boolean;
  error: string | null;
}

export interface RpcClientOptions {
  /** The WebSocket URL for a new connection (with a fresh ticket). Throwing counts as a failed attempt. */
  url(): Promise<string>;
  log: Logger;
  /** Runs after every successful open; the client reports connected once it resolves. Throwing drops the socket and retries. */
  onOpen?(): Promise<void>;
  onState?(state: RpcState): void;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  pingIntervalMs?: number;
  backoff?: { initialMs: number; maxMs: number };
  createSocket?(url: string): WebSocket;
}

export interface StreamHandlers {
  /** One Chunk's values. The Ack goes out when this returns (or its promise settles). */
  onValues(values: unknown[]): void | Promise<void>;
  /** null: the server completed the stream. An error: it failed, or the connection dropped. */
  onEnd?(error: T3Error | null): void;
}

export interface StreamHandle {
  readonly id: string;
  /** Interrupt the stream; no further callbacks. */
  close(): void;
}

interface PendingRequest {
  tag: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

const OPEN = 1;

export class RpcClient {
  private readonly opts: RpcClientOptions;
  private readonly requestTimeoutMs: number;
  private running = false;
  private socket: WebSocket | null = null;
  private socketOpen = false;
  private ready = false;
  private connecting = false;
  private lastError: string | null = null;
  private lastSeenAt = 0;
  private nextRequestId = 1;
  private readonly unary = new Map<string, PendingRequest>();
  private readonly streams = new Map<string, { tag: string; handlers: StreamHandlers }>();
  private openWaiters: { resolve(): void; reject(error: Error): void }[] = [];
  private readyWaiters: ((ready: boolean) => void)[] = [];
  private wake: (() => void) | null = null;
  private skipBackoff = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reported: RpcState = { connected: false, error: null };

  constructor(opts: RpcClientOptions) {
    this.opts = opts;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  }

  get connected(): boolean {
    return this.ready;
  }

  get error(): string | null {
    return this.lastError;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
    this.wake?.();
    this.socket?.close(1000, "vibeboard stopping");
    this.failInFlight(new T3Error("t3_offline", "The T3 client stopped"));
  }

  /** Drop the current socket (if any) and reconnect right away, skipping the backoff. */
  reconnectNow(): void {
    this.skipBackoff = true;
    if (this.socket) this.socket.close(1000, "reconnect");
    else this.wake?.();
  }

  /** Resolves true once connected, false when the current attempt fails or the time runs out. */
  waitReady(timeoutMs: number): Promise<boolean> {
    if (this.ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.readyWaiters = this.readyWaiters.filter((w) => w !== done);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.readyWaiters.push(done);
    });
  }

  /** A unary call. Rejects with T3Error: t3_offline when not connected or dropped mid-call, t3_timeout, or the server's failure. */
  async request<T>(tag: string, payload: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    await this.whenSocketOpen(timeoutMs);
    return new Promise<T>((resolve, reject) => {
      const id = String(this.nextRequestId++);
      const timer = setTimeout(() => {
        if (!this.unary.delete(id)) return;
        this.sendIfOpen({ _tag: "Interrupt", requestId: id });
        reject(new T3Error("t3_timeout", `T3 did not answer ${tag} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.unary.set(id, { tag, resolve: resolve as (v: unknown) => void, reject, timer });
      if (!this.sendIfOpen({ _tag: "Request", id, tag, payload, headers: [] })) {
        clearTimeout(timer);
        this.unary.delete(id);
        reject(new T3Error("t3_offline", "T3 is not connected"));
      }
    });
  }

  /** Open a stream on the current connection. It does not survive a reconnect: onEnd(t3_offline) fires instead. */
  stream(tag: string, payload: unknown, handlers: StreamHandlers): StreamHandle {
    const id = String(this.nextRequestId++);
    const handle: StreamHandle = {
      id,
      close: () => {
        if (this.streams.delete(id)) this.sendIfOpen({ _tag: "Interrupt", requestId: id });
      },
    };
    if (!this.socketOpen) {
      queueMicrotask(() => handlers.onEnd?.(new T3Error("t3_offline", "T3 is not connected")));
      return handle;
    }
    this.streams.set(id, { tag, handlers });
    this.sendIfOpen({ _tag: "Request", id, tag, payload, headers: [] });
    return handle;
  }

  /** A finite stream gathered into an array (e.g. git.runStackedAction's progress events). */
  async collect(tag: string, payload: unknown, opts: { timeoutMs?: number } = {}): Promise<unknown[]> {
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    await this.whenSocketOpen(timeoutMs);
    return new Promise((resolve, reject) => {
      const values: unknown[] = [];
      const timer = setTimeout(() => {
        handle.close();
        reject(new T3Error("t3_timeout", `T3 did not finish ${tag} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      const handle = this.stream(tag, payload, {
        onValues: (chunk) => {
          values.push(...chunk);
        },
        onEnd: (error) => {
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(values);
        },
      });
    });
  }

  // ------------------------------------------------------------------ connection lifecycle

  private async loop(): Promise<void> {
    const initial = this.opts.backoff?.initialMs ?? 1_000;
    const max = this.opts.backoff?.maxMs ?? 30_000;
    let delay = initial;
    while (this.running) {
      const wasReady = await this.connectOnce();
      if (!this.running) break;
      if (wasReady) delay = initial;
      if (this.skipBackoff) {
        this.skipBackoff = false;
        delay = initial;
        continue;
      }
      await this.sleep(delay);
      delay = Math.min(delay * 2, max);
    }
  }

  /** One connection attempt; resolves when that socket is gone. True if it became ready. */
  private async connectOnce(): Promise<boolean> {
    this.connecting = true;
    let url: string;
    try {
      url = await this.opts.url();
    } catch (error) {
      this.attemptFailed(error);
      return false;
    }
    if (!this.running) {
      this.attemptFailed(new T3Error("t3_offline", "The T3 client stopped"));
      return false;
    }
    let socket: WebSocket;
    try {
      socket = this.opts.createSocket ? this.opts.createSocket(url) : new WebSocket(url);
    } catch (error) {
      this.attemptFailed(error);
      return false;
    }
    this.socket = socket;
    const closed = new Promise<void>((resolve) => {
      socket.addEventListener("close", () => resolve());
    });
    const opened = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
        socket.close();
      }, this.opts.connectTimeoutMs ?? 10_000);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(true);
      });
      void closed.then(() => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (!opened || !this.running) {
      this.socket = null;
      this.attemptFailed(new T3Error("t3_offline", "T3 refused the WebSocket connection"));
      if (opened) socket.close();
      return false;
    }

    socket.addEventListener("message", (event) => this.onMessage(socket, (event as MessageEvent).data));
    this.socketOpen = true;
    this.connecting = false;
    this.lastSeenAt = Date.now();
    this.startPing(socket);
    for (const w of this.openWaiters.splice(0)) w.resolve();

    let becameReady = false;
    try {
      await this.opts.onOpen?.();
      becameReady = this.socket === socket && socket.readyState === OPEN;
    } catch (error) {
      this.lastError = messageOf(error);
      this.opts.log.warn("t3: setup after connect failed", { error: this.lastError });
      socket.close(1000, "setup failed");
    }
    if (becameReady) {
      this.ready = true;
      this.lastError = null;
      this.report();
      for (const w of this.readyWaiters.slice()) w(true);
    }

    await closed;
    this.stopPing();
    this.socket = null;
    this.socketOpen = false;
    this.ready = false;
    this.failInFlight(new T3Error("t3_offline", "The connection to T3 dropped"));
    if (becameReady) this.lastError = "The connection to T3 dropped";
    else for (const w of this.readyWaiters.slice()) w(false);
    this.report();
    return becameReady;
  }

  private attemptFailed(error: unknown): void {
    this.connecting = false;
    this.lastError = messageOf(error) || "T3 is not reachable";
    for (const w of this.openWaiters.splice(0)) w.reject(error instanceof T3Error ? error : new T3Error("t3_offline", this.lastError));
    for (const w of this.readyWaiters.slice()) w(false);
    this.report();
  }

  private report(): void {
    const state: RpcState = { connected: this.ready, error: this.ready ? null : this.lastError };
    if (state.connected === this.reported.connected && state.error === this.reported.error) return;
    this.reported = state;
    this.opts.onState?.(state);
  }

  private whenSocketOpen(timeoutMs: number): Promise<void> {
    if (this.socketOpen) return Promise.resolve();
    if (!this.running || !this.connecting) return Promise.reject(new T3Error("t3_offline", this.lastError ?? "T3 is not connected"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.openWaiters = this.openWaiters.filter((w) => w !== waiter);
        reject(new T3Error("t3_timeout", "Timed out waiting for the T3 connection"));
      }, timeoutMs);
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      this.openWaiters.push(waiter);
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wake = () => {
        this.wake = null;
        done();
      };
    });
  }

  private startPing(socket: WebSocket): void {
    const interval = this.opts.pingIntervalMs ?? 20_000;
    this.stopPing();
    let lastTickAt = Date.now();
    this.pingTimer = setInterval(() => {
      const at = Date.now();
      const verdict = pingVerdict(at, this.lastSeenAt, lastTickAt, interval);
      lastTickAt = at;
      if (verdict === "reconnect") {
        this.opts.log.warn("t3: no answer to pings, reconnecting");
        socket.close(4000, "ping timeout");
        return;
      }
      // The machine slept: the silence was ours. The server gets a full window to answer this ping.
      if (verdict === "resume") this.lastSeenAt = at;
      this.sendIfOpen({ _tag: "Ping" });
    }, interval);
    this.pingTimer.unref?.();
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private failInFlight(error: T3Error): void {
    for (const [id, pending] of this.unary) {
      clearTimeout(pending.timer);
      this.unary.delete(id);
      pending.reject(error);
    }
    const streams = [...this.streams.values()];
    this.streams.clear();
    for (const s of streams) s.handlers.onEnd?.(error);
  }

  private sendIfOpen(message: RpcClientMessage): boolean {
    const socket = this.socket;
    if (!socket || !this.socketOpen || socket.readyState !== OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  // ------------------------------------------------------------------ inbound

  private onMessage(socket: WebSocket, data: unknown): void {
    if (socket !== this.socket) return;
    this.lastSeenAt = Date.now();
    let message: RpcServerMessage;
    try {
      message = JSON.parse(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8")) as RpcServerMessage;
    } catch {
      this.opts.log.warn("t3: unparseable message from T3");
      return;
    }
    switch (message._tag) {
      case "Chunk":
        this.onChunk(socket, message.requestId, message.values);
        return;
      case "Exit":
        this.onExit(message.requestId, message.exit);
        return;
      case "Ping":
        this.sendIfOpen({ _tag: "Pong" });
        return;
      case "Pong":
        return;
      case "Defect":
        this.opts.log.error("t3: protocol defect from T3", { defect: messageOf(message.defect) });
        return;
    }
  }

  private onChunk(socket: WebSocket, requestId: string, values: unknown[]): void {
    const ack = () => {
      if (socket === this.socket) this.sendIfOpen({ _tag: "Ack", requestId });
    };
    const stream = this.streams.get(requestId);
    if (!stream) return ack();
    try {
      const result = stream.handlers.onValues(Array.isArray(values) ? values : []);
      if (result && typeof (result as Promise<void>).then === "function") {
        (result as Promise<void>).then(ack, (error) => {
          this.opts.log.error(`t3: ${stream.tag} handler failed`, { error: messageOf(error) });
          ack();
        });
        return;
      }
    } catch (error) {
      this.opts.log.error(`t3: ${stream.tag} handler failed`, { error: messageOf(error) });
    }
    ack();
  }

  private onExit(requestId: string, exit: { _tag: string; value?: unknown; cause?: unknown }): void {
    const pending = this.unary.get(requestId);
    if (pending) {
      clearTimeout(pending.timer);
      this.unary.delete(requestId);
      if (exit._tag === "Success") pending.resolve(exit.value);
      else pending.reject(errorFromCause(exit.cause, pending.tag));
      return;
    }
    const stream = this.streams.get(requestId);
    if (!stream) return;
    this.streams.delete(requestId);
    stream.handlers.onEnd?.(exit._tag === "Success" ? null : errorFromCause(exit.cause, stream.tag));
  }
}

/**
 * One keepalive tick: "reconnect" when the server has been silent for 2.5 intervals, else "ping". A tick that comes
 * more than two intervals after the last one means this process was suspended (the Mac slept): the server could not
 * have answered, so that silence does not count ("resume") and the connection is not dropped for it.
 */
export function pingVerdict(now: number, lastSeenAt: number, lastTickAt: number, interval: number): "ping" | "resume" | "reconnect" {
  if (now - lastTickAt > interval * 2) return "resume";
  return now - lastSeenAt > interval * 2.5 ? "reconnect" : "ping";
}
