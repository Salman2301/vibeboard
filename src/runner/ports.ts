// The machine-wide port allocator: a port is free when no dev server row holds it and
// it can actually be bound right now (something outside vibeboard may be listening).
import { createServer } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { PortSpec } from "../shared/config.ts";

/** true when the port can be bound. */
export type PortProbe = (port: number) => Promise<boolean>;

function canListen(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", (err: NodeJS.ErrnoException) => {
      // No IPv6 on this machine is not "in use".
      resolve(err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT");
    });
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

export const bindProbe: PortProbe = async (port) => {
  for (const host of ["127.0.0.1", "::1", undefined]) if (!(await canListen(port, host))) return false;
  return true;
};

export class PortAllocator {
  private readonly db: DatabaseSync;
  private readonly probe: PortProbe;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(db: DatabaseSync, probe: PortProbe = bindProbe) {
    this.db = db;
    this.probe = probe;
  }

  /**
   * Pick a port for `spec` and hand it to `claim` (which records it) before the next
   * allocation starts, so two concurrent starts never get the same port.
   */
  allocate<T>(spec: PortSpec, claim: (port: number) => T, opts: { prefer?: number | null } = {}): Promise<T> {
    const next = this.chain.then(async () => {
      const port = await this.pick(spec, opts.prefer ?? null);
      return claim(port);
    });
    this.chain = next.catch(() => {});
    return next;
  }

  private takenInDb(): Set<number> {
    const rows = this.db.prepare("SELECT port FROM dev_servers").all() as { port: number }[];
    return new Set(rows.map((r) => r.port));
  }

  private async pick(spec: PortSpec, prefer: number | null): Promise<number> {
    if (spec.fixed != null) {
      if (!(await this.probe(spec.fixed))) throw new Error(`port ${spec.fixed} is in use by another process`);
      return spec.fixed;
    }
    const range = spec.range;
    if (!range || range.length !== 2 || range[0] > range[1]) throw new Error("dev server port needs `fixed` or a `range` [from, to]");
    const taken = this.takenInDb();
    if (prefer != null && prefer >= range[0] && prefer <= range[1] && (await this.probe(prefer))) return prefer;
    for (let port = range[0]; port <= range[1]; port++) {
      if (taken.has(port)) continue;
      if (await this.probe(port)) return port;
    }
    throw new Error(`no free port in ${range[0]}-${range[1]}: every port is allocated or in use`);
  }
}
