// Owner mode away from this machine: a passcode (scrypt hash in credentials.json), hashed session
// tokens in owner_sessions with a 30-day sliding expiry, and a lockout keyed on the socket address.
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { HttpError } from "../core/context.ts";
import { sha256 } from "../core/util.ts";
import { readCredentials, updateCredentials } from "./credentials.ts";

export const OWNER_COOKIE = "vibeboard_owner";
export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** Sliding expiry is persisted at most this often, so a busy session does not write on every request. */
const SESSION_TOUCH_MS = 3600_000;

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const PASSCODE_MIN = 4;
const PASSCODE_MAX = 200;

type Clock = () => number;

function scrypt(passcode: string, salt: Buffer, params: typeof SCRYPT): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(passcode, salt, params.keylen, { N: params.N, r: params.r, p: params.p, maxmem: 64 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPasscode(passcode: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(passcode, salt, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}

export async function verifyPasscode(passcode: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, saltB64, hashB64] = stored.split("$");
  if (kind !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64");
  const params = { N: Number(n), r: Number(r), p: Number(p), keylen: expected.length };
  if (!Number.isInteger(params.N) || !Number.isInteger(params.r) || !Number.isInteger(params.p) || params.keylen === 0) return false;
  const actual = await scrypt(passcode, Buffer.from(saltB64, "base64"), params);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Session tokens are random; only their sha256 is stored. */
export class OwnerSessions {
  #db: DatabaseSync;
  #now: Clock;

  constructor(db: DatabaseSync, opts: { now?: Clock } = {}) {
    this.#db = db;
    this.#now = opts.now ?? Date.now;
  }

  create(label: string | null): string {
    const token = randomBytes(32).toString("base64url");
    const at = this.#now();
    this.#db
      .prepare("INSERT INTO owner_sessions (token_hash, label, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(sha256(token), label, iso(at), iso(at), iso(at + SESSION_TTL_MS));
    return token;
  }

  /** valid: the token names a live session · refreshed: its expiry just slid forward (re-send the cookie). */
  verify(token: string): { valid: boolean; refreshed: boolean } {
    if (!token) return { valid: false, refreshed: false };
    const hash = sha256(token);
    const row = this.#db.prepare("SELECT last_used_at, expires_at FROM owner_sessions WHERE token_hash = ?").get(hash) as
      | { last_used_at: string; expires_at: string }
      | undefined;
    if (!row) return { valid: false, refreshed: false };
    const at = this.#now();
    if (Date.parse(row.expires_at) <= at) {
      this.#db.prepare("DELETE FROM owner_sessions WHERE token_hash = ?").run(hash);
      return { valid: false, refreshed: false };
    }
    if (at - Date.parse(row.last_used_at) < SESSION_TOUCH_MS) return { valid: true, refreshed: false };
    this.#db.prepare("UPDATE owner_sessions SET last_used_at = ?, expires_at = ? WHERE token_hash = ?").run(iso(at), iso(at + SESSION_TTL_MS), hash);
    return { valid: true, refreshed: true };
  }

  revoke(token: string): void {
    this.#db.prepare("DELETE FROM owner_sessions WHERE token_hash = ?").run(sha256(token));
  }

  /** Forget every session (passcode changed), optionally keeping the caller's. */
  revokeAll(exceptToken?: string | null): number {
    const result = exceptToken
      ? this.#db.prepare("DELETE FROM owner_sessions WHERE token_hash <> ?").run(sha256(exceptToken))
      : this.#db.prepare("DELETE FROM owner_sessions").run();
    return Number(result.changes);
  }

  prune(): number {
    return Number(this.#db.prepare("DELETE FROM owner_sessions WHERE expires_at <= ?").run(iso(this.#now())).changes);
  }
}

export interface LockoutPolicy {
  maxFailures: number;
  windowMs: number;
  lockMs: number;
}

const DEFAULT_LOCKOUT: LockoutPolicy = { maxFailures: 5, windowMs: 15 * 60_000, lockMs: 15 * 60_000 };

interface FailureRecord {
  count: number;
  firstAt: number;
  lockedUntil: number;
}

/**
 * Unlock attempts per socket address. Tunnelled requests all arrive from loopback, so they share one
 * bucket. An attempt counts as soon as it starts, so parallel guesses cannot outrun the limit.
 */
export class UnlockLimiter {
  #records = new Map<string, FailureRecord>();
  #policy: LockoutPolicy;
  #now: Clock;

  constructor(policy: Partial<LockoutPolicy> = {}, now: Clock = Date.now) {
    this.#policy = { ...DEFAULT_LOCKOUT, ...policy };
    this.#now = now;
  }

  /** Milliseconds until `address` may try again; 0 when not locked. */
  lockedFor(address: string): number {
    this.#prune();
    const record = this.#records.get(address);
    return record ? Math.max(0, record.lockedUntil - this.#now()) : 0;
  }

  /** Starts an attempt: 0 when allowed (counted as a failure until `succeed`), else ms to wait. */
  begin(address: string): number {
    const waitMs = this.lockedFor(address);
    if (waitMs > 0) return waitMs;
    const at = this.#now();
    let record = this.#records.get(address);
    if (!record || at - record.firstAt > this.#policy.windowMs) {
      record = { count: 0, firstAt: at, lockedUntil: 0 };
      this.#records.set(address, record);
    }
    if (record.count >= this.#policy.maxFailures) {
      record.lockedUntil = at + this.#policy.lockMs;
      return this.#policy.lockMs;
    }
    record.count += 1;
    return 0;
  }

  /** The attempt was wrong; true when it used up the last try and locked the address. */
  fail(address: string): boolean {
    const record = this.#records.get(address);
    if (!record || record.count < this.#policy.maxFailures) return false;
    record.lockedUntil = Math.max(record.lockedUntil, this.#now() + this.#policy.lockMs);
    return true;
  }

  succeed(address: string): void {
    this.#records.delete(address);
  }

  #prune(): void {
    const at = this.#now();
    for (const [address, record] of this.#records) {
      if (record.lockedUntil <= at && at - record.firstAt > this.#policy.windowMs) this.#records.delete(address);
    }
  }
}

export class OwnerAuth {
  readonly sessions: OwnerSessions;
  #home: string;
  #limiter: UnlockLimiter;

  constructor(opts: { home: string; sessions: OwnerSessions; limiter?: UnlockLimiter }) {
    this.#home = opts.home;
    this.sessions = opts.sessions;
    this.#limiter = opts.limiter ?? new UnlockLimiter();
  }

  hasPasscode(): boolean {
    return typeof readCredentials(this.#home).ownerPasscode === "string";
  }

  /** Sets or replaces the passcode; every other owner session is signed out. */
  async setPasscode(passcode: unknown, keepSessionToken?: string | null): Promise<void> {
    if (typeof passcode !== "string" || passcode.length < PASSCODE_MIN || passcode.length > PASSCODE_MAX) {
      throw new HttpError(400, `The passcode must be ${PASSCODE_MIN} to ${PASSCODE_MAX} characters.`, "bad_passcode");
    }
    const hash = await hashPasscode(passcode);
    updateCredentials(this.#home, (c) => {
      c.ownerPasscode = hash;
    });
    this.sessions.revokeAll(keepSessionToken);
  }

  /** Checks the passcode for a request from `address` (the socket's, never a forwarded header); returns a new session token. */
  async unlock(passcode: unknown, address: string, label: string | null): Promise<string> {
    if (typeof passcode !== "string" || !passcode) throw new HttpError(400, "Enter the passcode.", "bad_passcode");
    const stored = readCredentials(this.#home).ownerPasscode;
    if (typeof stored !== "string") {
      throw new HttpError(409, "No owner passcode is set. Set one in Settings → Sharing on the machine running vibeboard.", "no_passcode");
    }
    const waitMs = this.#limiter.begin(address);
    if (waitMs > 0) throw lockedError(waitMs);
    if (!(await verifyPasscode(passcode, stored))) {
      if (this.#limiter.fail(address)) throw lockedError(this.#limiter.lockedFor(address));
      throw new HttpError(403, "Wrong passcode.", "wrong_passcode");
    }
    this.#limiter.succeed(address);
    return this.sessions.create(label);
  }
}

function lockedError(waitMs: number): HttpError {
  const minutes = Math.max(1, Math.ceil(waitMs / 60_000));
  return new HttpError(429, `Too many wrong passcodes. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, "locked");
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
