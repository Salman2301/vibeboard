// Runs image jobs on worker threads, so a capture's comparisons and thumbnails never hold up the daemon's requests. The
// workers start with the first job, end after a quiet while (their decoded images go with them) and never keep the
// process alive on their own. A worker that dies fails the job it had; the next job gets a new one.
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { PixelJob, PixelResult } from "./pixel-engine.ts";

const MAX_WORKERS = Math.max(1, Math.min(4, availableParallelism() - 1));
const IDLE_MS = 30_000;

interface Queued {
  job: PixelJob;
  resolve(result: PixelResult): void;
  reject(err: Error): void;
}

interface Slot {
  worker: Worker;
  current: Queued | null;
  idle: NodeJS.Timeout | null;
}

const slots = new Set<Slot>();
const queue: Queued[] = [];
let ids = 0;

/** Run a job on a free worker; rejects with the job's own error (`code` kept, e.g. ENOENT). */
export function runPixels(job: PixelJob): Promise<PixelResult> {
  return new Promise((resolve, reject) => {
    queue.push({ job, resolve, reject });
    pump();
  });
}

function pump(): void {
  while (queue.length > 0) {
    const free = [...slots].find((s) => !s.current) ?? (slots.size < MAX_WORKERS ? open() : null);
    if (!free) return;
    if (free.idle) clearTimeout(free.idle);
    free.idle = null;
    free.current = queue.shift() as Queued;
    free.worker.ref();
    free.worker.postMessage({ id: ++ids, job: free.current.job });
  }
}

function open(): Slot {
  const slot: Slot = { worker: new Worker(new URL("./pixel-worker.ts", import.meta.url)), current: null, idle: null };
  const finish = (settle: (q: Queued) => void) => {
    const done = slot.current;
    slot.current = null;
    if (done) settle(done);
  };
  slot.worker.on("message", (m: { result?: PixelResult; error?: { message: string; code?: string } }) => {
    finish((q) => (m.result ? q.resolve(m.result) : q.reject(Object.assign(new Error(m.error?.message ?? "image job failed"), m.error?.code ? { code: m.error.code } : {}))));
    slot.worker.unref();
    slot.idle = setTimeout(() => void slot.worker.terminate(), IDLE_MS);
    slot.idle.unref();
    pump();
  });
  let failure: Error | null = null;
  slot.worker.on("error", (err) => (failure = err as Error));
  slot.worker.on("exit", () => {
    if (slot.idle) clearTimeout(slot.idle);
    slots.delete(slot);
    finish((q) => q.reject(failure ?? new Error("the image worker stopped")));
    pump();
  });
  slots.add(slot);
  return slot;
}
