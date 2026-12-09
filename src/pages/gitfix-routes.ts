// HTTP routes of git recovery (docs/plans/core-flow-redesign.md, API): continue, skip or abort a stopped operation, take
// a side of one conflicted file, track an upstream, and Fix with AI. All owner-only (the router's default access), on
// the page's checkout (the client names the page, never a path). Registered from the pages module.
import type { Ctx, Router } from "../core/context.ts";
import type { FixAction, OperationAction, ResolveTake } from "../shared/gitfix.ts";
import { fix, operate, resolveConflict, setUpstream } from "./gitfix.ts";
import { asBody, flag, owner, pageCheckout, str } from "./gitwork-routes.ts";

export function registerGitFixRoutes(ctx: Ctx, router: Router): void {
  const base = "/api/p/:project/pages/:page/git";

  router.post(`${base}/operation`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await pageCheckout(ctx, rc);
    return operate(ctx, project, wc, { action: str(body, "action", { required: true }) as OperationAction, confirm: flag(body, "confirm") });
  });
  router.post(`${base}/resolve`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await pageCheckout(ctx, rc);
    return resolveConflict(ctx, project, wc, { path: str(body, "path", { required: true }) as string, take: str(body, "take", { required: true }) as ResolveTake });
  });
  router.post(`${base}/upstream`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await pageCheckout(ctx, rc);
    return setUpstream(ctx, project, wc, { upstream: str(body, "upstream", { required: true }) as string });
  });
  router.post(`${base}/fix`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await pageCheckout(ctx, rc);
    return fix(ctx, project, wc, { action: (str(body, "action") ?? "other") as FixAction, output: str(body, "output") ?? "" }, owner(rc));
  });
}
