// Ports for a new local stack: the localenv prompt suggests one that no other project's local env uses and nothing on
// this machine listens on, instead of a fixed example two projects would both take.
import { createServer } from "node:net";

/** Every port a localEnv env value points at (`host:5432`, `PORT=54329`). */
export function portsInEnv(env: Record<string, string> | undefined): number[] {
  const out: number[] = [];
  for (const value of Object.values(env ?? {})) {
    for (const m of String(value).matchAll(/(?::|^)(\d{4,5})\b/g)) {
      const n = Number(m[1]);
      if (n >= 1024 && n <= 65535) out.push(n);
    }
  }
  return out;
}

/** Whether nothing listens on 127.0.0.1:port. */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ port, host: "127.0.0.1", exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/**
 * The first base of ten ports (54330, 54340, …) whose ten ports are all outside `used` and free on this machine, so a
 * stack can take base for its database, base+1 for a cache, and so on. null when every block is taken.
 */
export async function freePortBase(used: Iterable<number>, isFree: (port: number) => Promise<boolean> = portFree, from = 54330, to = 54990): Promise<number | null> {
  const taken = new Set(used);
  for (let base = from; base <= to; base += 10) {
    let ok = true;
    for (let p = base; p < base + 10 && ok; p++) ok = !taken.has(p) && (await isFree(p));
    if (ok) return base;
  }
  return null;
}
