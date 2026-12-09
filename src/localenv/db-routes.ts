// Routes of the database tools (Setup → Database), owner only. The tools only ever touch a local target:
// detectDb refuses anything else, and production data without the local environment in use.
import { HttpError } from "../core/context.ts";
import type { RequestCtx, Router } from "../core/context.ts";
import type { DbInfo } from "../shared/db.ts";
import { readSchema, type DbSession } from "./db.ts";
import type { LocalEnvServiceImpl } from "./service.ts";

const MAX_SQL = 100_000;

export function registerDbRoutes(router: Router, localEnv: LocalEnvServiceImpl): void {
  const P = "/api/p/:project/db";

  const open = (rc: RequestCtx) => localEnv.dbOpen(rc.project().id);
  const need = (s: DbSession | null, info: DbInfo): DbSession => {
    if (!s) throw new HttpError(409, info.reason ?? "No database is available.", "db_unavailable");
    return s;
  };

  router.get(P, async (rc) => (await open(rc)).info);

  router.get(`${P}/schema`, async (rc) => {
    const { info, session } = await open(rc);
    return readSchema(need(session, info));
  });

  router.post(`${P}/query`, async (rc) => {
    const body = (await rc.body<Record<string, unknown>>()) ?? {};
    if (typeof body.sql !== "string" || !body.sql.trim()) throw new HttpError(400, "sql must be a statement", "invalid_body");
    if (body.sql.length > MAX_SQL) throw new HttpError(400, `sql is longer than ${MAX_SQL} characters`, "invalid_body");
    const write = body.write === true;
    if (write && body.confirm !== true) throw new HttpError(400, "Writes change the local database: send confirm: true (the page asks first).", "confirm_required");
    const { info, session } = await open(rc);
    return need(session, info).query(body.sql, write);
  });

  router.get(`${P}/migrations`, async (rc) => {
    return localEnv.migrations(rc.project().id);
  });
}
