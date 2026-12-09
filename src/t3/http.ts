// T3's HTTP endpoints: environment descriptor, auth, the shell snapshot, thread reads, uploads.
import { messageOf, T3Error } from "./errors.ts";
import type {
  WireAccessTokenResult,
  WireAuthSessionState,
  WireEnvironmentDescriptor,
  WireShellSnapshot,
  WireThreadProjection,
  WireTranscript,
} from "./wire.ts";

export const DEFAULT_T3_BASE_URL = "http://127.0.0.1:3773";
export const ORCHESTRATION_PROTOCOL = 2;
const PROTOCOL_HEADER = "x-t3-orchestration-protocol";

export interface HttpOptions {
  method?: "GET" | "POST";
  token?: string | null;
  /** JSON body. */
  json?: unknown;
  /** application/x-www-form-urlencoded body. */
  form?: Record<string, string>;
  /** Raw bytes body (uploads). */
  bytes?: { data: Uint8Array; mime: string };
  timeoutMs?: number;
}

/** "http://127.0.0.1:3773/" -> "http://127.0.0.1:3773"; throws on anything that is not an http(s) URL. */
export function normalizeBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new T3Error("t3_rejected", `Not a URL: ${input}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new T3Error("t3_rejected", `T3 base URL must be http(s): ${input}`);
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

export function wsUrl(baseUrl: string, ticket: string): string {
  const url = new URL(`${baseUrl}/ws`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL));
  return url.toString();
}

/** One HTTP call to T3. Network failures become t3_offline, HTTP failures a T3Error by status. */
export async function t3Fetch<T>(baseUrl: string, path: string, opts: HttpOptions = {}): Promise<T> {
  const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL), accept: "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | Uint8Array | undefined;
  if (opts.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(opts.form).toString();
  } else if (opts.bytes) {
    headers["content-type"] = opts.bytes.mime;
    body = opts.bytes.data;
  }
  let res: Response;
  try {
    res = await fetch(baseUrl + path, { method: opts.method ?? "GET", headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === "TimeoutError" || name === "AbortError") throw new T3Error("t3_timeout", `T3 did not answer ${path} in time`);
    throw new T3Error("t3_offline", `T3 is not reachable at ${baseUrl} (is T3 Code running?)`);
  }
  const text = await res.text().catch(() => "");
  if (res.ok) return (text ? JSON.parse(text) : null) as T;
  throw httpError(res.status, path, text);
}

function httpError(status: number, path: string, text: string): T3Error {
  let detail = text.slice(0, 300);
  try {
    detail = messageOf(JSON.parse(text)) || detail;
  } catch {}
  if (status === 401) return new T3Error("t3_auth", `T3 did not accept the token (expired, revoked or for another T3): ${detail}`);
  if (status === 403) return new T3Error("t3_scope", `T3 refused ${path}: ${detail}`);
  if (status === 404) return new T3Error("t3_not_found", `T3 has no ${path}: ${detail}`);
  if (status === 426) return new T3Error("t3_protocol", `T3 and vibeboard speak different orchestration protocols (vibeboard uses ${ORCHESTRATION_PROTOCOL}): ${detail}`);
  if (status >= 400 && status < 500) return new T3Error("t3_rejected", `T3 rejected ${path} (${status}): ${detail}`);
  return new T3Error("t3_failed", `T3 failed on ${path} (${status}): ${detail}`);
}

export const getEnvironment = (base: string) => t3Fetch<WireEnvironmentDescriptor>(base, "/.well-known/t3/environment", { timeoutMs: 5_000 });

export const getAuthSession = (base: string, token: string) => t3Fetch<WireAuthSessionState>(base, "/api/auth/session", { token });

export async function createWebSocketTicket(base: string, token: string): Promise<string> {
  const result = await t3Fetch<{ ticket: string; expiresAt: string }>(base, "/api/auth/websocket-ticket", { method: "POST", token, timeoutMs: 5_000 });
  return result.ticket;
}

/** Redeem a one-time pairing token (`t3 pair …`) for a bearer session. */
export function exchangePairingToken(base: string, pairingToken: string, label = "vibeboard"): Promise<WireAccessTokenResult> {
  return t3Fetch<WireAccessTokenResult>(base, "/oauth/token", {
    method: "POST",
    form: {
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: pairingToken.trim(),
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      client_label: label,
      client_device_type: "bot",
    },
  });
}

export const getShellSnapshot = (base: string, token: string) => t3Fetch<WireShellSnapshot>(base, "/api/orchestration/shell", { token, timeoutMs: 30_000 });

export const getTranscript = (base: string, token: string, threadId: string) =>
  t3Fetch<WireTranscript>(base, `/api/orchestration/threads/${encodeURIComponent(threadId)}/transcript`, { token, timeoutMs: 30_000 });

/** The recent window of a thread's projection (pending requests, plans and runs are always in it). */
export async function getRecentProjection(base: string, token: string, threadId: string): Promise<WireThreadProjection> {
  const snapshot = await t3Fetch<{ projection: WireThreadProjection }>(base, `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded`, { token, timeoutMs: 30_000 });
  return snapshot.projection;
}

/** POST the bytes to a signed upload URL from attachments.createUploadUrl (answers 204). */
export async function uploadAttachment(base: string, relativeUrl: string, data: Uint8Array, mime: string): Promise<void> {
  await t3Fetch<null>(base, relativeUrl, { method: "POST", bytes: { data, mime }, timeoutMs: 120_000 });
}
