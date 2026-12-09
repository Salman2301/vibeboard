// The platform module: settings, notifications, owner unlock, and the health / identity routes.
import { HttpError, type Ctx, type McpRegistry, type Module, type Router } from "../core/context.ts";
import type { Settings } from "../shared/types.ts";
import { clearCookie, parseCookies, setCookie } from "../daemon/cookies.ts";
import { normalizeAddress } from "../daemon/viewer.ts";
import type { Exec } from "./exec.ts";
import { jsonResult, toolResult } from "./mcp-result.ts";
import { Notifier } from "./notify.ts";
import { OWNER_COOKIE, OwnerAuth, OwnerSessions, SESSION_TTL_MS, type UnlockLimiter } from "./owner.ts";
import { SettingsStore, isPlainObject } from "./settings.ts";
import { VIBEBOARD_VERSION } from "./version.ts";

const PRUNE_SESSIONS_MS = 24 * 3600_000;

export interface PlatformModuleOptions {
  /** Runs osascript for macOS notifications (tests pass a stub). */
  exec?: Exec;
  platform?: NodeJS.Platform;
  limiter?: UnlockLimiter;
}

export function createPlatformModule(opts: PlatformModuleOptions = {}): Module {
  let sessions: OwnerSessions | null = null;
  let pruneTimer: ReturnType<typeof setInterval> | null = null;

  return {
    name: "platform",

    init(ctx: Ctx, router: Router, mcp: McpRegistry) {
      const settings = new SettingsStore(ctx.db, ctx.bus);
      const notify = new Notifier(ctx, { exec: opts.exec, platform: opts.platform });
      sessions = new OwnerSessions(ctx.db);
      const auth = new OwnerAuth({ home: ctx.home, sessions, limiter: opts.limiter });
      ctx.services.settings = settings;
      ctx.services.notify = notify;
      registerRoutes(router, settings, notify, auth);
      registerTools(mcp, settings);
    },

    start() {
      sessions?.prune();
      pruneTimer = setInterval(() => sessions?.prune(), PRUNE_SESSIONS_MS);
      pruneTimer.unref();
    },

    stop() {
      if (pruneTimer) clearInterval(pruneTimer);
      pruneTimer = null;
    },
  };
}

export const module: Module = createPlatformModule();

function registerRoutes(router: Router, settings: SettingsStore, notify: Notifier, auth: OwnerAuth): void {
  router.get("/api/health", () => ({ ok: true, version: VIBEBOARD_VERSION }), { access: "public" });
  router.get("/api/me", (rc) => rc.viewer, { access: "public" });

  router.post(
    "/api/owner/unlock",
    async (rc) => {
      const { passcode } = await rc.body<{ passcode?: unknown }>();
      // The socket address, never X-Forwarded-For: a client cannot pick its own lockout bucket.
      const address = normalizeAddress(rc.req.socket.remoteAddress);
      const label = String(rc.req.headers["user-agent"] ?? "").slice(0, 120) || null;
      const token = await auth.unlock(passcode, address, label);
      setCookie(rc.req, rc.res, OWNER_COOKIE, token, SESSION_TTL_MS / 1000);
      return { ok: true };
    },
    { access: "public" },
  );

  // Public so a stale cookie can always be cleared; it only ends the session it presents.
  router.delete(
    "/api/owner/session",
    (rc) => {
      const token = parseCookies(rc.req.headers.cookie)[OWNER_COOKIE];
      if (token) auth.sessions.revoke(token);
      clearCookie(rc.req, rc.res, OWNER_COOKIE);
      return { ok: true };
    },
    { access: "public" },
  );

  router.post("/api/owner/passcode", async (rc) => {
    const { passcode } = await rc.body<{ passcode?: unknown }>();
    const current = parseCookies(rc.req.headers.cookie)[OWNER_COOKIE] ?? null;
    await auth.setPasscode(passcode, current);
    return { ok: true };
  });

  router.get("/api/settings", () => settings.get());
  router.patch("/api/settings", async (rc) => settings.update(await rc.body()));

  router.get("/api/notifications", (rc) => {
    const unread = rc.query.get("unread");
    const limit = Number(rc.query.get("limit") ?? 100);
    return notify.list({ unreadOnly: unread === "1" || unread === "true", limit: Number.isFinite(limit) ? limit : 100 });
  });
  router.post("/api/notifications/read", async (rc) => {
    const { ids } = await rc.body<{ ids?: unknown }>();
    if (ids === "all") notify.markRead("all");
    else if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) notify.markRead(ids as string[]);
    else throw new HttpError(400, 'ids must be "all" or a list of notification ids.', "bad_ids");
    return { ok: true };
  });
}

function registerTools(mcp: McpRegistry, settings: SettingsStore): void {
  const settingsSchema = { type: "object", properties: { settings: { type: "object", description: "The full machine-wide vibeboard settings." } }, required: ["settings"] };

  mcp.tool({
    name: "get_settings",
    title: "Get settings",
    description: "Read vibeboard's machine-wide settings: T3 connection and defaults, git apply/push policy, tables, dev servers, visual diff, notifications, sharing and UI.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: settingsSchema,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async () => jsonResult({ settings: settings.get() }),
  });

  mcp.tool({
    name: "update_settings",
    title: "Update settings",
    description:
      'Change vibeboard settings with a deep-partial patch, e.g. {"patch": {"git": {"pushPolicy": "never"}}}. Objects merge; other values replace. Unknown keys or invalid values are rejected. Returns the full settings.',
    inputSchema: {
      type: "object",
      properties: { patch: { type: "object", description: "Deep-partial settings to merge (same shape as get_settings)." } },
      required: ["patch"],
      additionalProperties: false,
    },
    outputSchema: settingsSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (args) =>
      toolResult(() => {
        if (!isPlainObject(args.patch)) throw new Error("patch must be an object.");
        const updated: Settings = settings.update(args.patch);
        return jsonResult({ settings: updated });
      }),
  });
}
