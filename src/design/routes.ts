// HTTP routes of the design canvas (docs/plans/design-canvas.md, "HTTP API"; web: web/src/api/client.ts). Reads are
// `viewer` (guests see designs read-only); writes, Generate and Build are owner only (the router's default).
import type { Ctx, RequestCtx, Router } from "../core/context.ts";
import { HttpError } from "../core/context.ts";
import type { DesignConflict, DesignDoc, DesignFrame } from "../shared/design.ts";
import type { Author, Viewer } from "../shared/types.ts";
import { launchBuildThread, launchDesignThread } from "./launch.ts";
import { DesignConflictError, MAX_SNAPSHOT_BYTES, OWNER_WRITER, type DesignStore } from "./store.ts";

const P = "/api/p/:project/design";

/** Pages of the HTML route load nothing but images and Google Fonts, and run no script. */
const HTML_CSP = "default-src 'none'; img-src https: http: data: 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; base-uri 'none'; form-action 'none'";

const ownerAuthor = (viewer: Viewer): Author => ({ kind: "owner", name: viewer.name || "Owner" });

/** A 409 design_conflict answer with the frame as the daemon has it (DesignConflict). */
function sendConflict(rc: RequestCtx, err: DesignConflictError): undefined {
  const body: DesignConflict = { error: err.message, code: "design_conflict", current: err.current };
  const text = JSON.stringify(body);
  rc.res.writeHead(409, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), "cache-control": "no-store" });
  rc.res.end(text);
  return undefined;
}

async function withConflict<T>(rc: RequestCtx, fn: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DesignConflictError) return sendConflict(rc, err);
    throw err;
  }
}

export function registerDesignRoutes(ctx: Ctx, router: Router, store: DesignStore): void {
  router.get(P, (rc): DesignDoc => ({ frames: store.list(rc.project().id) }), { access: "viewer" });
  router.get(`${P}/frames/:id`, (rc): DesignFrame => store.get(rc.project().id, rc.params.id), { access: "viewer" });

  router.post(`${P}/frames`, async (rc) => {
    const project = rc.project();
    const body = await rc.body<Record<string, unknown>>();
    const place = !body || typeof body !== "object" || typeof body.x !== "number" || typeof body.y !== "number";
    return store.create(project.id, body, OWNER_WRITER, { place });
  });
  router.put(`${P}/frames/:id`, async (rc) => {
    const project = rc.project();
    const body = await rc.body();
    return withConflict(rc, () => store.put(project.id, rc.params.id, body, OWNER_WRITER));
  });
  router.delete(`${P}/frames/:id`, (rc) => {
    store.delete(rc.project().id, rc.params.id);
    return { ok: true };
  });
  router.post(`${P}/batch`, async (rc) => {
    const project = rc.project();
    const body = await rc.body();
    return withConflict(rc, () => store.batch(project.id, body, OWNER_WRITER));
  });
  router.post(`${P}/import`, async (rc) => {
    const project = rc.project();
    const body = await rc.body();
    return withConflict(rc, () => store.importHtml(project.id, body, OWNER_WRITER).frame);
  });

  router.get(
    `${P}/frames/:id/html`,
    (rc) => {
      const project = rc.project();
      const ids = rc.query.get("ids") === "1" || rc.query.get("ids") === "true";
      const html = store.html(project.id, rc.params.id, ids);
      rc.res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(html),
        "cache-control": "no-store",
        "content-security-policy": HTML_CSP,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      });
      rc.res.end(html);
      return undefined;
    },
    { access: "viewer" },
  );

  router.put(`${P}/frames/:id/snapshot`, async (rc) => {
    const project = rc.project();
    const frame = store.get(project.id, rc.params.id);
    const version = Number(rc.query.get("version") ?? frame.version);
    const length = Number(rc.req.headers["content-length"] ?? 0);
    if (length > MAX_SNAPSHOT_BYTES) throw new HttpError(413, "The render is larger than 8 MB", "too_large");
    store.putSnapshot(project.id, frame.id, version, await rc.raw());
    return { ok: true };
  });
  router.get(
    `${P}/frames/:id/snapshot`,
    async (rc) => {
      const project = rc.project();
      store.get(project.id, rc.params.id);
      const png = await store.snapshot(project.id, rc.params.id);
      if (!png) throw new HttpError(404, "No render of the current version", "no_snapshot");
      rc.res.writeHead(200, { "content-type": "image/png", "content-length": png.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
      rc.res.end(png);
      return undefined;
    },
    { access: "viewer" },
  );

  router.post(`${P}/generate`, async (rc) => launchDesignThread(ctx, store, rc.project().id, await rc.body(), ownerAuthor(rc.viewer)));
  router.post(`${P}/build`, async (rc) => launchBuildThread(ctx, store, rc.project().id, await rc.body(), ownerAuthor(rc.viewer)));
}
