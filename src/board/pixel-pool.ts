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
  bucket: number;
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

function jobKey(job: PixelJob): string {
  return job.op === "variant" ? job.src : job.a;
}

function hashKey(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pickBucket(): number {
  const used = new Set([...slots].map((s) => s.bucket));
  for (let b = 0; b < MAX_WORKERS; b++) if (!used.has(b)) return b;
  return 0;
}

function pump(): void {
  while (queue.length > 0) {
    const byBucket = new Map<number, Slot>();
    let firstFree: Slot | null = null;
    for (const s of slots) {
      byBucket.set(s.bucket, s);
      if (!s.current && !firstFree) firstFree = s;
    }
    if (!firstFree) {
      if (slots.size >= MAX_WORKERS) return;
      startOn(open(hashKey(jobKey(queue[0].job)) % MAX_WORKERS), queue.shift() as Queued);
      continue;
    }
    // Prefer a queued job whose pinned affinity bucket is already free (keeps decoded caches hot without shifting as workers exit).
    let pickSlot: Slot | null = null;
    let pickIdx = 0;
    for (let i = 0; i < queue.length; i++) {
      const target = byBucket.get(hashKey(jobKey(queue[i].job)) % MAX_WORKERS);
      if (target && !target.current) {
        pickSlot = target;
        pickIdx = i;
        break;
      }
    }
    if (!pickSlot) {
      if (slots.size < MAX_WORKERS && !byBucket.has(hashKey(jobKey(queue[0].job)) % MAX_WORKERS)) {
        startOn(open(hashKey(jobKey(queue[0].job)) % MAX_WORKERS), queue.shift() as Queued);
        continue;
      }
      pickSlot = firstFree;
      pickIdx = 0;
    }
    const [item] = queue.splice(pickIdx, 1);
    startOn(pickSlot, item);
  }
}

function startOn(slot: Slot, item: Queued): void {
  if (slot.idle) clearTimeout(slot.idle);
  slot.idle = null;
  slot.current = item;
  slot.worker.ref();
  slot.worker.postMessage({ id: ++ids, job: item.job });
}

function open(preferredBucket?: number): Slot {
  const bucket = preferredBucket !== undefined && ![...slots].some((s) => s.bucket === preferredBucket) ? preferredBucket : pickBucket();
  const slot: Slot = { bucket, worker: new Worker(new URL("./pixel-worker.ts", import.meta.url)), current: null, idle: null };
  slot.worker.unref();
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
