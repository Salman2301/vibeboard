// In-process event bus for live updates. Every event gets a sequence number; the last few hundred
// are kept so an SSE client that reconnects with Last-Event-ID can catch up without a refetch.
import type { EventBus, Logger } from "./context.ts";
import type { VibeBoardEvent } from "../shared/types.ts";

export interface SequencedEvent {
  seq: number;
  event: VibeBoardEvent;
}

export interface ReplayBus extends EventBus {
  /** Sequence number of the last event emitted (the start value before any). */
  readonly lastSeq: number;
  /**
   * Events after `seq`. complete=false when some of them are gone (fell out of the ring, or `seq`
   * comes from before this daemon started): the client must refetch instead of replaying.
   */
  since(seq: number): { events: SequencedEvent[]; complete: boolean };
}

export interface EventBusOptions {
  /** Ring size (default 500). */
  capacity?: number;
  /**
   * First sequence number minus one. Defaults to the start time in ms, so sequence numbers keep
   * increasing across daemon restarts and a Last-Event-ID from a previous run is seen as a gap.
   */
  startSeq?: number;
  log?: Logger;
}

export function createEventBus(opts: EventBusOptions = {}): ReplayBus {
  const capacity = Math.max(1, opts.capacity ?? 500);
  const startSeq = opts.startSeq ?? Date.now();
  const ring: SequencedEvent[] = [];
  const listeners = new Set<(event: VibeBoardEvent, seq: number) => void>();
  let seq = startSeq;

  return {
    get lastSeq() {
      return seq;
    },
    emit(event) {
      seq += 1;
      ring.push({ seq, event });
      if (ring.length > capacity) ring.shift();
      for (const listener of [...listeners]) {
        try {
          listener(event, seq);
        } catch (err) {
          opts.log?.error(`event listener failed on ${event.type}`, err);
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    since(after) {
      if (!Number.isFinite(after) || after < startSeq || after > seq) return { events: [], complete: false };
      const oldest = ring.length ? ring[0].seq : seq + 1;
      if (after + 1 < oldest) return { events: [], complete: false };
      return { events: ring.filter((e) => e.seq > after), complete: true };
    },
  };
}
