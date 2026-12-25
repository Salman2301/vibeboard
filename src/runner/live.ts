// A web app's page served live from one checkout: the dev servers a capture would start there, and the page's URL.
import { HttpError, type Ctx } from "../core/context.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { Project } from "../shared/types.ts";
import type { DevServerManager, DevServerUse } from "./devservers.ts";
import { startServersAt } from "./execute.ts";

/**
 * The URL of `path` on the app's base service at `checkout`, with its dev servers started when down. They stay up
 * after this returns and stop only once idle, so each call counts as use. 422 live_unsupported for an app that is
 * not a Playwright web app or has no dev server.
 */
export async function liveUrlAt(
  deps: { ctx: Ctx; devServers: Pick<DevServerManager, "ensure"> },
  input: { project: Project; config: VibeBoardConfig; appKey: string; checkout: string; path: string | null },
): Promise<{ url: string }> {
  const { project, config, appKey } = input;
  const app = config.apps?.[appKey];
  if (!app) throw new HttpError(404, `Unknown app "${appKey}"`, "unknown_app");
  if (app.platform !== "web" || app.runner !== "playwright") throw new HttpError(422, "Live view works for web apps only, for now.", "live_unsupported");
  const uses: DevServerUse[] = [];
  try {
    const servers = await startServersAt(
      { ctx: deps.ctx, devServers: deps.devServers as DevServerManager },
      {
        project,
        config,
        appKey,
        app,
        at: input.checkout,
        runDir: input.checkout,
        uses,
        step: () => undefined,
        say: (line) => deps.ctx.log.debug(`live ${project.slug}: ${line}`),
        signal: new AbortController().signal,
        checkAbort: () => undefined,
      },
    );
    if (!servers.baseUrl) throw new HttpError(422, `The app "${appKey}" has no dev server in vibeboard.config.json.`, "live_unsupported");
    return { url: new URL(input.path ?? "/", servers.baseUrl).toString() };
  } finally {
    for (const use of uses) use.release();
  }
}
