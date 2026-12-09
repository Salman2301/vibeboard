// The share module: guest links and the public tunnel to the daemon.
import { HttpError, type Ctx, type McpRegistry, type Module, type Router, type ShareService } from "../core/context.ts";
import { now, parseJson, toJson } from "../core/util.ts";
import type { GuestLink, Id, ShareStatus, Viewer } from "../shared/types.ts";
import { jsonResult, toolResult } from "../platform/mcp-result.ts";
import { GuestStore, type GuestInput } from "./guests.ts";
import { TunnelManager, reservedShareForPort, type ActiveProvider, type TunnelDeps, type TunnelSnapshot } from "./tunnel.ts";

/** kv: whether the owner wants the tunnel up (restored on restart) and the process last started. */
const RUNTIME_KEY = "share.runtime";
/** kv: set once zrok was asked for a reserved share pointing at this daemon. */
const DETECTED_KEY = "share.detected";
const AVAILABLE_TTL_MS = 60_000;

interface ShareRuntime {
  wantUp: boolean;
  active: { provider: ActiveProvider; pid: number | null } | null;
}

export interface ShareOptions {
  tunnel?: Partial<TunnelDeps>;
  now?: () => number;
  /** Look for a reserved zrok share on first start (default true). */
  detectZrok?: boolean;
}

export class ShareServiceImpl implements ShareService {
  #ctx: Ctx;
  #guests: GuestStore;
  #tunnel: TunnelManager;
  #available: { at: number; list: ActiveProvider[] } | null = null;
  #opts: ShareOptions;

  constructor(ctx: Ctx, opts: ShareOptions = {}) {
    this.#ctx = ctx;
    this.#opts = opts;
    this.#guests = new GuestStore(ctx.db, { now: opts.now });
    this.#tunnel = new TunnelManager(opts.tunnel, (snapshot) => this.#changed(snapshot));
  }

  status(): ShareStatus {
    const snap = this.#tunnel.snapshot();
    const configured = this.#ctx.services.settings.get().share.tunnel;
    return {
      tunnel: snap.state === "off" ? configured : (snap.provider ?? configured),
      state: snap.state,
      publicUrl: snap.publicUrl,
      error: snap.error,
      available: this.#availableProviders(),
    };
  }

  async start(): Promise<ShareStatus> {
    const { tunnel: provider, zrokShareName } = this.#ctx.services.settings.get().share;
    if (provider === "none") {
      const installed = this.#availableProviders();
      const hint = installed.length ? `installed: ${installed.join(", ")}` : "install zrok, cloudflared or tailscale";
      throw new HttpError(400, `Choose a tunnel in Settings → Sharing first (${hint}).`, "no_tunnel");
    }
    this.#saveRuntime({ ...this.#runtime(), wantUp: true });
    await this.#tunnel.start(provider, { port: this.#ctx.port, zrokShareName: provider === "zrok" ? zrokShareName : null });
    return this.status();
  }

  async stop(): Promise<ShareStatus> {
    this.#saveRuntime({ ...this.#runtime(), wantUp: false });
    await this.#tunnel.stop();
    return this.status();
  }

  /** Daemon shutdown: end the tunnel but remember that the owner wants it, so the next start restores it. */
  async shutdown(): Promise<void> {
    await this.#tunnel.stop();
  }

  guests(): GuestLink[] {
    return this.#guests.list();
  }

  createGuest(input: GuestInput): GuestLink {
    const projects = this.#ctx.services.projects;
    if (!projects) throw new HttpError(503, "Projects are not available yet.", "starting");
    const snap = this.#tunnel.snapshot();
    const base = snap.state === "up" && snap.publicUrl ? snap.publicUrl : this.#ctx.origin;
    return this.#guests.create(input, base, (ref) => projects.get(ref).id);
  }

  revokeGuest(id: Id): void {
    this.#guests.revoke(id);
  }

  viewerForToken(token: string): Viewer | null {
    return this.#guests.viewerForToken(token);
  }

  /** Module start: adopt a reserved zrok share for this port once, clean up a tunnel an earlier daemon left, restore. */
  async restore(): Promise<void> {
    if (this.#opts.detectZrok !== false) await this.#detectZrokDefault();
    const runtime = this.#runtime();
    if (runtime.active) {
      await this.#tunnel.cleanupStale(runtime.active).catch((err) => this.#ctx.log.warn("could not clean up the previous tunnel", err));
      this.#saveRuntime({ ...runtime, active: null });
    }
    if (runtime.wantUp) {
      const status = await this.start();
      this.#ctx.log.info(`tunnel ${status.tunnel}: ${status.state}${status.publicUrl ? ` at ${status.publicUrl}` : ""}${status.error ? ` (${status.error})` : ""}`);
    }
  }

  async #detectZrokDefault(): Promise<void> {
    if (this.#kv(DETECTED_KEY)) return;
    const share = this.#ctx.services.settings.get().share;
    if (share.tunnel !== "none" || share.zrokShareName) return this.#setKv(DETECTED_KEY, now());
    if (!this.#tunnel.binary("zrok")) return;
    const overview = await this.#tunnel.zrokOverview();
    if (overview === null) return;
    this.#setKv(DETECTED_KEY, now());
    const name = reservedShareForPort(overview, this.#ctx.port);
    if (!name) return;
    this.#ctx.services.settings.update({ share: { tunnel: "zrok", zrokShareName: name } });
    this.#ctx.log.info(`sharing: using the reserved zrok share "${name}"`);
  }

  #availableProviders(): ActiveProvider[] {
    const at = Date.now();
    if (!this.#available || at - this.#available.at > AVAILABLE_TTL_MS) this.#available = { at, list: this.#tunnel.available() };
    return [...this.#available.list];
  }

  #changed(snapshot: TunnelSnapshot): void {
    const running = snapshot.state === "starting" || snapshot.state === "up";
    this.#saveRuntime({ ...this.#runtime(), active: running && snapshot.provider ? { provider: snapshot.provider, pid: snapshot.pid } : null });
    try {
      this.#ctx.bus.emit({ type: "share.status", status: this.status() });
    } catch (err) {
      this.#ctx.log.error("could not emit share.status", err);
    }
    if (snapshot.state === "failed") this.#ctx.log.warn(`tunnel ${snapshot.provider} failed: ${snapshot.error}`);
  }

  #runtime(): ShareRuntime {
    const value = parseJson<Partial<ShareRuntime>>(this.#kv(RUNTIME_KEY), {});
    return { wantUp: value.wantUp === true, active: value.active ?? null };
  }

  #saveRuntime(runtime: ShareRuntime): void {
    this.#setKv(RUNTIME_KEY, toJson(runtime));
  }

  #kv(key: string): string | null {
    const row = this.#ctx.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  #setKv(key: string, value: string): void {
    this.#ctx.db
      .prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(key, value, now());
  }
}

export function createShareModule(opts: ShareOptions = {}): Module {
  let service: ShareServiceImpl | null = null;
  let log: Ctx["log"] | null = null;
  return {
    name: "share",
    init(ctx: Ctx, router: Router, mcp: McpRegistry) {
      log = ctx.log;
      service = new ShareServiceImpl(ctx, opts);
      ctx.services.share = service;
      registerRoutes(router, service);
      registerTools(mcp, service, ctx);
    },
    start() {
      // Tunnels can take seconds to come up: never hold the daemon's start for them.
      service?.restore().catch((err) => log?.warn("restoring the tunnel failed", err));
    },
    async stop() {
      await service?.shutdown();
    },
  };
}

export const module: Module = createShareModule();

function registerRoutes(router: Router, share: ShareServiceImpl): void {
  router.get("/api/share", () => share.status());
  router.post("/api/share/start", () => share.start());
  router.post("/api/share/stop", () => share.stop());
  router.get("/api/guests", () => share.guests());
  router.post("/api/guests", async (rc) => share.createGuest(await rc.body<GuestInput>()));
  router.delete("/api/guests/:id", (rc) => {
    share.revokeGuest(rc.params.id);
    return { ok: true };
  });
}

function guestState(link: GuestLink): "active" | "revoked" | "expired" {
  if (link.revokedAt) return "revoked";
  return link.expiresAt && Date.parse(link.expiresAt) <= Date.now() ? "expired" : "active";
}

function registerTools(mcp: McpRegistry, share: ShareServiceImpl, ctx: Ctx): void {
  const guestSchema = { type: "object", description: "A guest link (the full URL only at creation)." };

  mcp.tool({
    name: "create_guest_link",
    title: "Create a guest link",
    description:
      "Create a named, revocable guest link (/g/<token>) so someone can view or comment on a project's board through the tunnel. Guest comments wait for the owner's approval. The full URL is returned only once.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Who the link is for; shown on their comments." },
        projects: { type: "array", items: { type: "string" }, description: "Project ids or slugs. Default: the current project." },
        role: { type: "string", enum: ["comment", "view"], description: "comment (default) or view only." },
        expires_in_days: { type: ["number", "null"], description: "Days until it expires (default 30); null = never." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    outputSchema: { type: "object", properties: { guest: guestSchema, tunnel: { type: "object" } }, required: ["guest", "tunnel"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: (args, mc) =>
      toolResult(() => {
        const refs = Array.isArray(args.projects) && args.projects.length ? args.projects.map(String) : [mc.project().id];
        const guest = share.createGuest({
          name: String(args.name ?? ""),
          projectIds: refs.map((ref) => ctx.services.projects.get(ref).id),
          role: args.role === "view" ? "view" : "comment",
          expiresInDays: args.expires_in_days === undefined ? undefined : (args.expires_in_days as number | null),
        });
        const tunnel = share.status();
        const lines = [`Guest link "${guest.name}" (${guest.role}${guest.expiresAt ? `, expires ${guest.expiresAt.slice(0, 10)}` : ", never expires"}):`, guest.url ?? "", "This URL is shown only once."];
        if (tunnel.state !== "up") lines.push(`The tunnel is ${tunnel.state}, so this URL only works on this machine. Start sharing in Settings → Sharing, then create a new link.`);
        return jsonResult({ guest, tunnel }, lines.join("\n"));
      }),
  });

  mcp.tool({
    name: "list_guest_links",
    title: "List guest links",
    description: "List guest links with their projects, role, state (active / revoked / expired), expiry and last visit. Tokens are never shown again.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: { type: "object", properties: { guests: { type: "array", items: guestSchema } }, required: ["guests"] },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async () => {
      const guests = share.guests().map((g) => ({ ...g, state: guestState(g) }));
      const text = guests.length ? guests.map((g) => `${g.id}  ${g.name}  ${g.role}  ${g.state}  ${g.tokenPreview}…`).join("\n") : "No guest links.";
      return jsonResult({ guests }, text);
    },
  });

  mcp.tool({
    name: "revoke_guest_link",
    title: "Revoke a guest link",
    description: "Revoke a guest link by id: it stops working immediately (open pages lose access within 15 s).",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The guest link id (gst_…)." } }, required: ["id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handler: (args) =>
      toolResult(() => {
        share.revokeGuest(String(args.id ?? ""));
        return jsonResult({ ok: true, id: String(args.id) }, `Revoked ${String(args.id)}.`);
      }),
  });
}
