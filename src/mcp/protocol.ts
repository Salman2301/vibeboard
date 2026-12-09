// Model Context Protocol wire helpers shared by the HTTP server and the stdio pipe:
// JSON-RPC shapes and errors, version negotiation, URI templates, argument checks,
// pagination cursors and Server-Sent Events framing. No I/O besides reading SSE bodies.

/** Sent by the stdio pipe: the agent's working directory, URI-encoded. */
export const CWD_HEADER = "x-vibeboard-cwd";

export const LATEST_PROTOCOL_VERSION = "2025-06-18";
/** Newest first. 2024-11-05 only works through the stdio pipe (its HTTP transport differs). */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ["2025-06-18", "2025-03-26", "2024-11-05"];

export function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
}

/** True when the negotiated version has 2025-06-18 features (titles, outputSchema, structuredContent, resource_link). */
export function hasStructuredOutput(version: string): boolean {
  return version >= "2025-06-18";
}

// ------------------------------------------------------------------ JSON-RPC

export type JsonRpcId = string | number;

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const ErrorCode = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** Transport-level problems (no session, bad headers). */
  server: -32000,
  resourceNotFound: -32002,
  cancelled: -32800,
} as const;

export class RpcError extends Error {
  code: number;
  data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function isRequest(msg: JsonRpcMessage): boolean {
  return typeof msg.method === "string" && msg.id !== undefined && msg.id !== null;
}

export function isNotification(msg: JsonRpcMessage): boolean {
  return typeof msg.method === "string" && (msg.id === undefined || msg.id === null);
}

export function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
  return !!value && typeof value === "object" && !Array.isArray(value) && (value as JsonRpcMessage).jsonrpc === "2.0";
}

export function rpcResult(id: JsonRpcId | null, result: unknown): JsonRpcMessage {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcMessage {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

export function notification(method: string, params?: Record<string, unknown>): JsonRpcMessage {
  return params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
}

/** A stable map key for a request id (1 and "1" are different requests). */
export const idKey = (id: JsonRpcId): string => `${typeof id}:${id}`;

// ------------------------------------------------------------------ logging levels (RFC 5424)

export const LOG_LEVELS = ["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (LOG_LEVELS as readonly string[]).includes(value);
}

export function levelAllows(threshold: LogLevel, level: LogLevel): boolean {
  return LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(threshold);
}

// ------------------------------------------------------------------ URI templates (RFC 6570 subset)

export interface UriTemplate {
  template: string;
  /** Literal characters: more literal text = more specific, tried first. */
  specificity: number;
  match(uri: string): Record<string, string> | null;
}

export function isUriTemplate(uri: string): boolean {
  return /\{[^}]+\}/.test(uri);
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Compiles `{var}` (one path segment), `{+var}` (reserved: may span "/") and `{?a,b}`
 * (optional query) expressions into a matcher. Values come back URI-decoded.
 */
export function compileUriTemplate(template: string): UriTemplate {
  const names: string[] = [];
  let queryNames: string[] = [];
  let pattern = "";
  let specificity = 0;
  let last = 0;
  for (const m of template.matchAll(/\{([+?]?)([A-Za-z0-9_.,]+)\}/g)) {
    const literal = template.slice(last, m.index);
    pattern += escapeRegex(literal);
    specificity += literal.length;
    last = m.index + m[0].length;
    const [, op, vars] = m;
    if (op === "?") {
      queryNames = vars.split(",");
      pattern += "(?:\\?([^#]*))?";
    } else {
      names.push(vars);
      pattern += op === "+" ? "(.+?)" : "([^/?#]+?)";
    }
  }
  const tail = template.slice(last);
  pattern += escapeRegex(tail);
  specificity += tail.length;
  const regex = new RegExp(`^${pattern}$`);
  return {
    template,
    specificity,
    match(uri) {
      const m = regex.exec(uri);
      if (!m) return null;
      const params: Record<string, string> = {};
      names.forEach((name, i) => (params[name] = safeDecode(m[i + 1])));
      if (queryNames.length && m[names.length + 1]) {
        const query = new URLSearchParams(m[names.length + 1]);
        for (const name of queryNames) {
          const value = query.get(name);
          if (value !== null) params[name] = value;
        }
      }
      return params;
    },
  };
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// ------------------------------------------------------------------ argument validation

type JsonSchema = Record<string, unknown>;

/**
 * A deliberately small JSON Schema check: required properties and the primitive type
 * (and enum) of each given property. Returns human-readable problems, empty when fine.
 */
export function validateArgs(schema: JsonSchema, args: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  for (const name of required) if (args[name] === undefined || args[name] === null) problems.push(`missing required argument "${name}"`);
  const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
  for (const [name, value] of Object.entries(args)) {
    const prop = properties[name];
    if (!prop || value === undefined) continue;
    const types = prop.type === undefined ? [] : Array.isArray(prop.type) ? (prop.type as string[]) : [prop.type as string];
    if (types.length && !types.some((t) => matchesType(t, value))) problems.push(`"${name}" must be ${types.join(" or ")}, got ${describeType(value)}`);
    else if (Array.isArray(prop.enum) && !prop.enum.includes(value)) problems.push(`"${name}" must be one of ${prop.enum.map((v) => JSON.stringify(v)).join(", ")}`);
  }
  return problems;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return !!value && typeof value === "object" && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

// ------------------------------------------------------------------ pagination

export function paginate<T>(items: T[], cursor: unknown, pageSize: number): { page: T[]; nextCursor?: string } {
  let start = 0;
  if (cursor !== undefined && cursor !== null) {
    const decoded = typeof cursor === "string" ? Number(Buffer.from(cursor, "base64url").toString("utf8")) : NaN;
    if (!Number.isInteger(decoded) || decoded < 0) throw new RpcError(ErrorCode.invalidParams, "Invalid cursor");
    start = decoded;
  }
  const page = items.slice(start, start + pageSize);
  const next = start + pageSize;
  return next < items.length ? { page, nextCursor: Buffer.from(String(next)).toString("base64url") } : { page };
}

// ------------------------------------------------------------------ Server-Sent Events

export function sseEvent(data: unknown): string {
  return `event: message\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface SseEvent {
  event: string;
  data: string;
  id: string | null;
}

/** Parses an SSE byte stream into events (comments and retry hints are skipped). */
export async function* readSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  let id: string | null = null;
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.search(/\r\n|\r|\n/)) >= 0) {
      // A trailing "\r" may be the first half of a "\r\n" split across chunks.
      if (buffer[newline] === "\r" && newline === buffer.length - 1) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + (buffer.startsWith("\r\n", newline) ? 2 : 1));
      if (line === "") {
        if (data.length) yield { event, data: data.join("\n"), id };
        event = "message";
        data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "data") data.push(value);
      else if (field === "event") event = value;
      else if (field === "id") id = value;
    }
  }
  if (data.length) yield { event, data: data.join("\n"), id };
}
