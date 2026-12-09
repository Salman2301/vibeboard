// The owner's inbox: stored notifications, live notification events, and an optional macOS banner.
import type { DatabaseSync } from "node:sqlite";
import type { Ctx, NotifyService } from "../core/context.ts";
import { newId, now } from "../core/util.ts";
import type { AppNotification, Id, NotificationKind } from "../shared/types.ts";
import { execCommand, type Exec } from "./exec.ts";

const KEEP = 1000;
const MAX_EVENTS_ON_READ = 100;

interface Row {
  id: string;
  project_id: string | null;
  kind: string;
  title: string;
  body: string;
  link: string;
  created_at: string;
  read_at: string | null;
}

function fromRow(row: Row): AppNotification {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind as NotificationKind,
    title: row.title,
    body: row.body,
    link: row.link,
    createdAt: row.created_at,
    readAt: row.read_at,
  };
}

export class Notifier implements NotifyService {
  #ctx: Ctx;
  #exec: Exec;
  #platform: NodeJS.Platform;
  #inserted = 0;

  constructor(ctx: Ctx, opts: { exec?: Exec; platform?: NodeJS.Platform } = {}) {
    this.#ctx = ctx;
    this.#exec = opts.exec ?? execCommand;
    this.#platform = opts.platform ?? process.platform;
  }

  get #db(): DatabaseSync {
    return this.#ctx.db;
  }

  /** Never throws: a notification is never worth failing the caller's work. */
  notify(n: Omit<AppNotification, "id" | "createdAt" | "readAt">): AppNotification {
    const notification: AppNotification = {
      id: newId("ntf"),
      projectId: n.projectId ?? null,
      kind: n.kind,
      title: String(n.title ?? "").slice(0, 200),
      body: String(n.body ?? "").slice(0, 2000),
      link: String(n.link ?? "/"),
      createdAt: now(),
      readAt: null,
    };
    try {
      this.#db
        .prepare("INSERT INTO notifications (id, project_id, kind, title, body, link, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)")
        .run(notification.id, notification.projectId, notification.kind, notification.title, notification.body, notification.link, notification.createdAt);
      if (++this.#inserted % 50 === 0) this.#prune();
    } catch (err) {
      this.#ctx.log.error("could not store a notification", err);
    }
    try {
      this.#ctx.bus.emit({ type: "notification", notification });
    } catch (err) {
      this.#ctx.log.error("could not emit a notification", err);
    }
    this.#desktop(notification);
    return notification;
  }

  list(opts: { unreadOnly?: boolean; limit?: number } = {}): AppNotification[] {
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 100)), 500);
    const where = opts.unreadOnly ? "WHERE read_at IS NULL" : "";
    const rows = this.#db.prepare(`SELECT * FROM notifications ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(limit) as unknown as Row[];
    return rows.map(fromRow);
  }

  markRead(ids: Id[] | "all"): void {
    const at = now();
    let changed: Row[];
    if (ids === "all") {
      changed = this.#db.prepare("SELECT * FROM notifications WHERE read_at IS NULL ORDER BY created_at DESC LIMIT ?").all(MAX_EVENTS_ON_READ) as unknown as Row[];
      this.#db.prepare("UPDATE notifications SET read_at = ? WHERE read_at IS NULL").run(at);
    } else {
      const unique = [...new Set(ids.filter((id) => typeof id === "string"))];
      if (!unique.length) return;
      const marks = unique.map(() => "?").join(", ");
      changed = this.#db.prepare(`SELECT * FROM notifications WHERE read_at IS NULL AND id IN (${marks})`).all(...unique) as unknown as Row[];
      this.#db.prepare(`UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND id IN (${marks})`).run(at, ...unique);
    }
    // Other open tabs update their badge from these.
    for (const row of changed.slice(0, MAX_EVENTS_ON_READ)) this.#ctx.bus.emit({ type: "notification", notification: { ...fromRow(row), readAt: at } });
  }

  #prune(): void {
    this.#db.prepare("DELETE FROM notifications WHERE id NOT IN (SELECT id FROM notifications ORDER BY created_at DESC LIMIT ?)").run(KEEP);
  }

  #desktop(n: AppNotification): void {
    if (this.#platform !== "darwin") return;
    let enabled = false;
    try {
      enabled = this.#ctx.services.settings?.get().notifications.macos === true;
    } catch {}
    if (!enabled) return;
    const script = `display notification ${appleScriptString(n.body || n.title)} with title "vibeboard" subtitle ${appleScriptString(n.title)}`;
    this.#exec("osascript", ["-e", script], { timeoutMs: 5000 })
      .then((r) => {
        if (r.code !== 0) this.#ctx.log.warn(`macOS notification failed: ${r.stderr.trim() || `exit ${r.code}`}`);
      })
      .catch((err) => this.#ctx.log.warn("macOS notification failed", err));
  }
}

/** An AppleScript string literal: quotes and backslashes escaped, line breaks flattened. */
export function appleScriptString(text: string): string {
  const clean = text.replace(/[\r\n]+/g, " ").slice(0, 500);
  return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
