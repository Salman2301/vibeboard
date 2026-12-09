// `vibeboard share [start|stop|status]`: the tunnel guests reach the board through.
import type { ShareStatus } from "../../shared/types.ts";
import { UsageError, flagBool } from "../args.ts";
import type { Io } from "../args.ts";
import { FAIL, OK, SKIP } from "../command.ts";
import type { Command } from "../command.ts";
import { connect } from "../project.ts";

function print(io: Io, status: ShareStatus): void {
  if (status.state === "up") io.out(`${OK} Sharing through ${status.tunnel}: ${status.publicUrl ?? "(no public URL yet)"}`);
  else if (status.state === "starting") io.out(`… Starting the ${status.tunnel} tunnel`);
  else if (status.state === "failed") io.out(`${FAIL} The ${status.tunnel} tunnel failed: ${status.error ?? "unknown error"}`);
  else io.out(`${SKIP} Not sharing.`);
  if (status.state !== "up") {
    const available = status.available.filter((t) => t !== "none");
    io.out(available.length ? `Tunnels available: ${available.join(", ")}` : "No tunnel tool found: install zrok, cloudflared or tailscale.");
  }
  if (status.state === "up") io.out("Create guest links in the app (Share) to let someone in.");
}

export const share: Command = {
  name: "share",
  summary: "Start, stop or show the sharing tunnel",
  usage: `Usage: vibeboard share [start|stop|status] [--json]

Shares the boards through a tunnel (zrok, cloudflared or tailscale, as set in Settings)
so guests with a link can view and comment. Guests only see the projects their link grants.

Options:
  --json   Print the share status as JSON`,
  flags: { json: "boolean" },
  async run(args, io) {
    const [action = "status", extra] = args.positionals;
    if (extra) throw new UsageError(`Unexpected argument "${extra}"`);
    if (!["start", "stop", "status"].includes(action)) throw new UsageError(`Unknown action "${action}": use start, stop or status`);
    const client = await connect(io, { spawn: action === "start" });
    const status =
      action === "status"
        ? await client.get<ShareStatus>("/api/share")
        : await client.post<ShareStatus>(`/api/share/${action}`, undefined, { timeoutMs: 120_000 });
    if (flagBool(args, "json")) io.out(JSON.stringify(status, null, 2));
    else print(io, status);
    return status.state === "failed" ? 1 : 0;
  },
};
