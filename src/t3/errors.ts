// T3 failures as HttpErrors, so a route that calls ctx.services.t3 answers with a status and a code
// the web app (and the tasks outbox) can act on.
import { HttpError } from "../core/context.ts";

export type T3ErrorCode =
  /** T3 is not reachable, or the connection dropped before an answer: the outcome is unknown, retry with the same command id. */
  | "t3_offline"
  | "t3_timeout"
  /** T3 refused the request; a retry with the same command id is refused again. */
  | "t3_rejected"
  /** The token lacks a scope the call needs. */
  | "t3_scope"
  /** T3 did not accept the token (expired, revoked or wrong server). */
  | "t3_auth"
  /** T3 speaks another orchestration protocol (upgrade one side). */
  | "t3_protocol"
  | "t3_not_found"
  | "t3_failed";

const STATUS: Record<T3ErrorCode, number> = {
  t3_offline: 503,
  t3_timeout: 504,
  t3_rejected: 409,
  t3_scope: 502,
  t3_auth: 502,
  t3_protocol: 502,
  t3_not_found: 404,
  t3_failed: 502,
};

const DEFINITE: readonly T3ErrorCode[] = ["t3_rejected", "t3_scope", "t3_auth", "t3_protocol", "t3_not_found"];

export class T3Error extends HttpError {
  declare code: T3ErrorCode;
  /** T3 answered and said no: retrying the same command id cannot succeed. */
  definite: boolean;
  constructor(code: T3ErrorCode, message: string) {
    super(STATUS[code], message, code);
    this.name = "T3Error";
    this.definite = DEFINITE.includes(code);
  }
}

export function isT3Error(error: unknown): error is T3Error {
  return error instanceof T3Error;
}

interface CauseReason {
  _tag: "Fail" | "Die" | "Interrupt";
  error?: unknown;
  defect?: unknown;
}

/** Flatten an encoded Effect Cause (an array of reasons, or the older Sequential/Parallel tree). */
export function causeReasons(cause: unknown): CauseReason[] {
  if (Array.isArray(cause)) return cause.flatMap(causeReasons);
  if (!cause || typeof cause !== "object") return [];
  const node = cause as Record<string, unknown>;
  switch (node._tag) {
    case "Fail":
    case "Die":
    case "Interrupt":
      return [node as unknown as CauseReason];
    case "Sequential":
    case "Parallel":
      return [...causeReasons(node.left), ...causeReasons(node.right)];
    default:
      return [];
  }
}

/** The most readable message inside an error value: `message` (+ `detail`), a nested cause, or the tag. */
export function messageOf(value: unknown, depth = 0): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value !== "object" || depth > 4) return String(value);
  const v = value as Record<string, unknown>;
  if (typeof v.message === "string" && v.message.trim()) {
    return typeof v.detail === "string" && v.detail.trim() && v.detail !== v.message ? `${v.message} (${v.detail})` : v.message;
  }
  if (typeof v.error_description === "string") return v.error_description;
  if (typeof v.error === "string") return v.error;
  if (v.cause !== undefined) {
    const inner = messageOf(v.cause, depth + 1);
    if (inner) return inner;
  }
  if (typeof v._tag === "string") return v._tag;
  try {
    return JSON.stringify(value).slice(0, 300);
  } catch {
    return String(value);
  }
}

/** A failed RPC exit as a T3Error. `what` names the call for the message ("launchThread"). */
export function errorFromCause(cause: unknown, what: string): T3Error {
  const reasons = causeReasons(cause);
  const fails = reasons.filter((r) => r._tag === "Fail");
  const dies = reasons.filter((r) => r._tag === "Die");
  if (fails.length === 0 && dies.length === 0) return new T3Error("t3_offline", `T3 interrupted ${what}`);
  const auth = fails.find((r) => (r.error as { _tag?: string } | undefined)?._tag === "EnvironmentAuthorizationError");
  if (auth) {
    const scope = (auth.error as { requiredScope?: string }).requiredScope;
    const detail = messageOf(auth.error);
    return new T3Error("t3_scope", `${what} needs the T3 scope ${scope ?? "(unknown)"}: ${detail}. Re-pair vibeboard with that scope.`);
  }
  const messages = [...new Set([...fails.map((r) => messageOf(r.error)), ...dies.map((r) => messageOf(r.defect))].filter(Boolean))];
  // PullRequestOperationError says when the host has no such pull request.
  const notFound = fails.some((r) => (r.error as { reason?: string } | undefined)?.reason === "not-found");
  if (notFound) return new T3Error("t3_not_found", `T3 found nothing for ${what}: ${messages.join("; ") || "not found"}`);
  return new T3Error("t3_rejected", `T3 rejected ${what}: ${messages.join("; ") || "no reason given"}`);
}
