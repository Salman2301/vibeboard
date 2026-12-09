// Guest links: a random token per link, stored only as its sha256 plus a 6-char preview. The full
// URL is returned once, at creation.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { HttpError } from "../core/context.ts";
import { newId, parseJson, sha256, toJson } from "../core/util.ts";
import type { GuestLink, Id, Viewer } from "../shared/types.ts";

export const DEFAULT_GUEST_DAYS = 30;
const MAX_GUEST_DAYS = 3650;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** last_seen_at is written at most this often per guest. */
const SEEN_THROTTLE_MS = 60_000;

interface Row {
  id: string;
  name: string;
  project_ids: string;
  role: string;
  token_hash: string;
  token_prefix: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_seen_at: string | null;
}

export interface GuestInput {
  name: string;
  projectIds: Id[];
  role: "comment" | "view";
  /** undefined = 30 days; null = never expires. */
  expiresInDays?: number | null;
}

export class GuestStore {
  #db: DatabaseSync;
  #now: () => number;

  constructor(db: DatabaseSync, opts: { now?: () => number } = {}) {
    this.#db = db;
    this.#now = opts.now ?? Date.now;
  }

  /** `resolveProject` maps an id (or slug) to the canonical project id, throwing 404 for unknown ones. */
  create(input: GuestInput, baseUrl: string, resolveProject: (idOrSlug: string) => Id): GuestLink {
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 80) throw new HttpError(400, "Give the guest link a name (up to 80 characters).", "bad_name");
    if (input.role !== "comment" && input.role !== "view") throw new HttpError(400, 'role must be "comment" or "view".', "bad_role");
    if (!Array.isArray(input.projectIds) || input.projectIds.length === 0 || !input.projectIds.every((p) => typeof p === "string")) {
      throw new HttpError(400, "Pick at least one project for the guest link.", "bad_projects");
    }
    const days = input.expiresInDays === undefined ? DEFAULT_GUEST_DAYS : input.expiresInDays;
    if (days !== null && (typeof days !== "number" || !Number.isFinite(days) || days <= 0 || days > MAX_GUEST_DAYS)) {
      throw new HttpError(400, `expiresInDays must be null (never) or a number of days up to ${MAX_GUEST_DAYS}.`, "bad_expiry");
    }
    const projectIds = [...new Set(input.projectIds.map(resolveProject))];

    const token = randomBytes(32).toString("base64url");
    const at = this.#now();
    const row: Row = {
      id: newId("gst"),
      name,
      project_ids: toJson(projectIds),
      role: input.role,
      token_hash: sha256(token),
      token_prefix: token.slice(0, 6),
      created_at: iso(at),
      expires_at: days === null ? null : iso(at + days * 24 * 3600_000),
      revoked_at: null,
      last_seen_at: null,
    };
    this.#db
      .prepare("INSERT INTO guests (id, name, project_ids, role, token_hash, token_prefix, created_at, expires_at, revoked_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)")
      .run(row.id, row.name, row.project_ids, row.role, row.token_hash, row.token_prefix, row.created_at, row.expires_at);
    return { ...toGuestLink(row), url: `${baseUrl.replace(/\/+$/, "")}/g/${token}` };
  }

  list(): GuestLink[] {
    const rows = this.#db.prepare("SELECT * FROM guests ORDER BY created_at DESC, rowid DESC").all() as unknown as Row[];
    return rows.map(toGuestLink);
  }

  get(id: Id): GuestLink {
    const row = this.#db.prepare("SELECT * FROM guests WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new HttpError(404, "Guest link not found.", "not_found");
    return toGuestLink(row);
  }

  /** Idempotent; 404 for an unknown id. */
  revoke(id: Id): GuestLink {
    this.get(id);
    this.#db.prepare("UPDATE guests SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(iso(this.#now()), id);
    return this.get(id);
  }

  viewerForToken(token: string): Viewer | null {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
    const row = this.#db.prepare("SELECT * FROM guests WHERE token_hash = ?").get(sha256(token)) as Row | undefined;
    if (!row || row.revoked_at) return null;
    const at = this.#now();
    if (row.expires_at && Date.parse(row.expires_at) <= at) return null;
    if (!row.last_seen_at || at - Date.parse(row.last_seen_at) > SEEN_THROTTLE_MS) {
      this.#db.prepare("UPDATE guests SET last_seen_at = ? WHERE id = ?").run(iso(at), row.id);
    }
    return { role: "guest", name: row.name, guestId: row.id, projectIds: parseJson<Id[]>(row.project_ids, []), canComment: row.role === "comment" };
  }
}

function toGuestLink(row: Row): GuestLink {
  return {
    id: row.id,
    name: row.name,
    projectIds: parseJson<Id[]>(row.project_ids, []),
    role: row.role === "view" ? "view" : "comment",
    tokenPreview: row.token_prefix,
    url: null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastSeenAt: row.last_seen_at,
  };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
