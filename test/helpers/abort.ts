// Fakes that wait for an AbortSignal must also see a signal that was aborted before they were called, as the
// real exec does (src/runner/procs.ts): an "abort" listener added after the abort never fires, and a fake that
// only listens hangs whenever a cancel lands before the fake process "starts" (a busy machine, CI).

/** Runs `fn` once `signal` aborts, on a microtask when it already has; never without a signal. */
export function onAbort(signal: AbortSignal | undefined, fn: () => void): void {
  if (!signal) return;
  if (signal.aborted) queueMicrotask(fn);
  else signal.addEventListener("abort", fn, { once: true });
}
