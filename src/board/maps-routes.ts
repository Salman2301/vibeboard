// HTTP routes for element maps, matching web/src/api/client.ts: GET /api/p/:project/maps/:hash
// (guests: read, through guestMap's allow-list: no sources, components, component table, styles or aria;
// only maps of the project's own shots).
import { HttpError } from "../core/context.ts";
import type { Ctx, Router } from "../core/context.ts";
import type { ElementMap } from "../shared/types.ts";
import { isHash } from "./images.ts";
import { guestMap, type MapStore } from "./maps.ts";

export function registerMapRoutes(ctx: Ctx, router: Router, maps: MapStore): void {
  router.get(
    "/api/p/:project/maps/:hash",
    async (rc): Promise<ElementMap> => {
      const project = rc.project();
      const hash = rc.params.hash.replace(/\.json$/, "");
      // Content-addressed files are shared by nothing but the hash: only a shot of this project names it.
      const owned = isHash(hash) && !!ctx.db.prepare("SELECT 1 FROM shots WHERE project_id = ? AND map_hash = ? LIMIT 1").get(project.id, hash);
      const map = owned ? await maps.read(project.id, hash) : null;
      if (!map) throw new HttpError(404, "Element map not found", "map_not_found");
      return rc.viewer.role === "guest" ? guestMap(map) : map;
    },
    { access: "viewer" },
  );
}
