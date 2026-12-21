// A pixel worker thread: takes one PixelJob at a time from pixel-pool.ts and answers with its result or its error.
import { parentPort } from "node:worker_threads";
import { PixelEngine, type PixelJob } from "./pixel-engine.ts";

const engine = new PixelEngine();

parentPort?.on("message", ({ id, job }: { id: number; job: PixelJob }) => {
  try {
    parentPort?.postMessage({ id, result: engine.run(job) });
  } catch (err) {
    const { message, code } = err as NodeJS.ErrnoException;
    parentPort?.postMessage({ id, error: { message, code } });
  }
});
